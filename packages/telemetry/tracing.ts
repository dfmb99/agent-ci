import { trace, SpanStatusCode } from "@opentelemetry/api";
import {
  TracerProvider,
  SimpleSpanProcessor,
  ConsoleSpanExporter,
} from "@opentelemetry/sdk-trace";

export function initTracing() {
  if (process.env.AGENTCI_TRACE !== "console") return async () => {};
  const provider = new TracerProvider({
    spanProcessors: [
      new SimpleSpanProcessor({ exporter: new ConsoleSpanExporter() }),
    ],
  });
  trace.setGlobalTracerProvider(provider);
  return () => provider.shutdown();
}
export const tracer = trace.getTracer("agentci");

export async function span<T>(name: string, work: () => Promise<T>) {
  const operation = tracer.startSpan(name);
  try {
    return await work();
  } catch (error) {
    operation.setStatus({ code: SpanStatusCode.ERROR });
    throw error;
  } finally {
    operation.end();
  }
}
