import {
  S3Client,
  HeadBucketCommand,
  CreateBucketCommand,
  GetObjectCommand,
  PutObjectCommand,
  ListObjectsV2Command,
  DeleteObjectCommand,
  DeleteBucketCommand,
} from "@aws-sdk/client-s3";
import { randomUUID } from "node:crypto";
import { maxObjectBytes } from "../contracts/worker.js";
import { sha256 } from "../core/workflow.js";
import type { Staged } from "../persistence/engine.js";

export interface ObjectStore {
  ready(): Promise<void>;
  stage(attempt: string, data: Buffer): Promise<Staged>;
  read(object: Staged): Promise<Buffer>;
  remove(key: string): Promise<void>;
  scan(): AsyncIterable<{ key: string; updated: Date }>;
}

export class S3Store implements ObjectStore {
  private s3: S3Client;
  private endpoint: string;
  constructor(
    public bucket = process.env.AGENTCI_S3_BUCKET ?? "agentci-local",
  ) {
    this.endpoint = process.env.AGENTCI_S3_URL ?? "http://127.0.0.1:59000";
    const local = ["127.0.0.1", "localhost", "[::1]"].includes(
      new URL(this.endpoint).hostname,
    );
    const accessKeyId =
      process.env.AGENTCI_S3_KEY ?? (local ? "agentci-dev" : undefined);
    const secretAccessKey =
      process.env.AGENTCI_S3_SECRET ??
      (local ? "local-storage-only" : undefined);
    if (!accessKeyId || !secretAccessKey)
      throw new Error("Configure scoped object store credentials");
    if (!local && new URL(this.endpoint).protocol !== "https:")
      throw new Error("Remote storage requires HTTPS");
    this.s3 = new S3Client({
      endpoint: this.endpoint,
      region: process.env.AGENTCI_S3_REGION ?? "us-east-1",
      forcePathStyle: true,
      credentials: {
        accessKeyId,
        secretAccessKey,
        sessionToken: process.env.AGENTCI_S3_SESSION_TOKEN,
      },
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
      maxAttempts: 1,
    });
  }
  async ready() {
    await this.s3.send(new HeadBucketCommand({ Bucket: this.bucket }), {
      abortSignal: AbortSignal.timeout(2500),
    });
  }
  async initialize(create: boolean) {
    try {
      await this.ready();
    } catch (error) {
      if (
        !create ||
        (error as { $metadata?: { httpStatusCode?: number } }).$metadata
          ?.httpStatusCode !== 404
      )
        throw error;
      try {
        await this.s3.send(new CreateBucketCommand({ Bucket: this.bucket }), {
          abortSignal: AbortSignal.timeout(4000),
        });
      } catch (race) {
        if ((race as Error).name !== "BucketAlreadyOwnedByYou") throw race;
      }
    }
  }
  async stage(attempt: string, data: Buffer) {
    if (!data.length || data.length > maxObjectBytes)
      throw new Error("Object size out of bounds");
    const key = "attempts/" + attempt + "/" + randomUUID();
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: data,
        ContentLength: data.length,
        ContentType: "application/octet-stream",
        IfNoneMatch: "*",
      }),
      { abortSignal: AbortSignal.timeout(3500) },
    );
    return { key, digest: sha256(data), bytes: data.length };
  }
  async read(object: Staged) {
    if (object.bytes < 1 || object.bytes > maxObjectBytes)
      throw new Error("Manifest size out of bounds");
    const response = await this.s3.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: object.key }),
      { abortSignal: AbortSignal.timeout(3500) },
    );
    if (!response.Body) throw new Error("No object body");
    const body = response.Body as NodeJS.ReadableStream &
      AsyncIterable<Buffer> & { destroy(): void };
    try {
      if (response.ContentLength !== object.bytes)
        throw new Error("Object length mismatch");
      let length = 0;
      const buffers: Buffer[] = [];
      for await (const chunk of body) {
        length += chunk.length;
        if (length > object.bytes)
          throw new Error("Object exceeds manifest size");
        buffers.push(chunk);
      }
      const data = Buffer.concat(buffers);
      if (length !== object.bytes || sha256(data) !== object.digest)
        throw new Error("Object checksum mismatch");
      return data;
    } finally {
      body.destroy();
    }
  }
  async remove(key: string) {
    await this.s3.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
      { abortSignal: AbortSignal.timeout(3000) },
    );
  }
  async *scan() {
    let cursor: string | undefined;
    do {
      const page = await this.s3.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: "attempts/",
          ContinuationToken: cursor,
        }),
        { abortSignal: AbortSignal.timeout(4000) },
      );
      for (const object of page.Contents ?? []) {
        if (object.Key && object.LastModified)
          yield { key: object.Key, updated: object.LastModified };
      }
      cursor = page.NextContinuationToken;
    } while (cursor);
  }
  async disposeTestBucket() {
    if (!/^agentci-test-[a-f0-9]{16}$/.test(this.bucket))
      throw new Error("Expected disposable bucket");
    for await (const object of this.scan()) await this.remove(object.key);
    await this.s3.send(new DeleteBucketCommand({ Bucket: this.bucket }), {
      abortSignal: AbortSignal.timeout(4000),
    });
  }
  close() {
    this.s3.destroy();
  }
}
