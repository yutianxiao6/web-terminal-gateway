"use strict";

process.stdout.write("startup-one");
setTimeout(() => process.stdout.write("-two\r\n"), 80);
process.stdin.on("data", (chunk) => {
  const text = chunk.toString();
  process.stdout.write(`INPUT:${JSON.stringify(text)}\r\n`);
  if (text.includes("__BIG_OUTPUT__")) {
    process.stdout.write(`BIG_OUTPUT_START${"x".repeat(4096)}BIG_OUTPUT_END\r\n`);
  }
  if (text.includes("exit")) process.exit(7);
});
