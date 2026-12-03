import { SaxesParser } from "saxes";
import type { Completion } from "../contracts/worker.js";
import { OutputError } from "./archive.js";

const maxReport = 256 * 1024;
type Report = NonNullable<Completion["report"]>;

export function parseJunit(xml: Buffer): Report {
  if (!xml.length || xml.length > maxReport)
    throw new OutputError("JUnit report exceeds 256 KiB");
  const parser = new SaxesParser();
  const report: Report = { tests: 0, failed: 0, failures: [] };
  const parents: string[] = [];
  let active: { name: string; detail: string; failed: boolean } | undefined;
  let detailDepth: number | undefined;
  let root = false;
  function text(value: string) {
    if (active && detailDepth !== undefined && active.detail.length < 2048)
      active.detail = (active.detail + value).slice(0, 2048);
  }
  parser.on("doctype", () => {
    throw new OutputError("JUnit DTDs are disabled");
  });
  parser.on("error", () => {
    throw new OutputError("Malformed JUnit XML");
  });
  parser.on("opentag", (tag) => {
    const parent = parents.at(-1);
    if (!parent) {
      if (root || !["testsuite", "testsuites"].includes(tag.name))
        throw new OutputError("Expected JUnit document");
      root = true;
    }
    parents.push(tag.name);
    if (parents.length > 32)
      throw new OutputError("JUnit XML nesting exceeds limit");
    if (tag.name === "testcase" && parent === "testsuite") {
      if (active || ++report.tests > 10000)
        throw new OutputError("JUnit test count exceeds limit");
      const name =
        [tag.attributes.classname, tag.attributes.name]
          .filter(Boolean)
          .join(".") || "unnamed";
      active = { name: name.slice(0, 512), detail: "", failed: false };
    } else if (
      active &&
      parent === "testcase" &&
      ["failure", "error"].includes(tag.name)
    ) {
      active.failed = true;
      detailDepth = parents.length;
      const message = tag.attributes.message;
      if (message) text(message + "\n");
    }
  });
  parser.on("text", text);
  parser.on("cdata", text);
  parser.on("closetag", (tag) => {
    if (detailDepth === parents.length) detailDepth = undefined;
    if (tag.name === "testcase" && parents.at(-2) === "testsuite" && active) {
      if (active.failed) {
        report.failed++;
        if (report.failures.length < 50)
          report.failures.push({
            name: active.name,
            detail: active.detail.trim(),
          });
      }
      active = undefined;
    }
    parents.pop();
  });
  parser.write(xml.toString("utf8")).close();
  if (!root) throw new OutputError("Empty JUnit XML");
  return report;
}
