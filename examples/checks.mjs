import fs from "node:fs";
import add from "./verified/add.cjs";
const failure =
  add(2, 3) === 5 ? "" : '<failure message="Expected 2 + 3 to equal 5"/>';
fs.writeFileSync(
  "unit.xml",
  '<testsuite><testcase classname="arithmetic" name="addition">' +
    failure +
    "</testcase></testsuite>",
);
if (failure) process.exitCode = 1;
