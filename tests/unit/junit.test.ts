import { expect, test } from "vitest";
import { parseJunit } from "../../packages/execution/junit.js";

test("extracts structured JUnit names and details and recognizes errors", () => {
  const xml =
    '<testsuites><testsuite><testcase classname="suite" name="passes"/><testcase classname="suite" name="fails">' +
    '<failure message="expected">used &lt; instead of &gt;</failure></testcase><testcase name="errored">' +
    "<error><![CDATA[stack here]]></error></testcase></testsuite></testsuites>";
  expect(parseJunit(Buffer.from(xml))).toEqual({
    tests: 3,
    failed: 2,
    failures: [
      { name: "suite.fails", detail: "expected\nused < instead of >" },
      { name: "errored", detail: "stack here" },
    ],
  });
});
test.each([
  '<!DOCTYPE testsuites [<!ENTITY example SYSTEM "file:///etc/passwd">]><testsuites>&example;</testsuites>',
  "<testsuites><testsuite></testsuites>",
  "<root/>",
  "<testsuites>" + ".".repeat(262145) + "</testsuites>",
  "<testsuites>" +
    "<testsuite>".repeat(33) +
    "</testsuite>".repeat(33) +
    "</testsuites>",
])("rejects malformed, oversized or non-JUnit XML (%s)", (xml) => {
  expect(() => parseJunit(Buffer.from(xml))).toThrow();
});
