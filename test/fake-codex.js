"use strict";

process.stdout.write("startup-one");
setTimeout(() => process.stdout.write("-two\r\n"), 80);
process.stdin.on("data", (chunk) => {
  const text = chunk.toString();
  process.stdout.write(`INPUT:${JSON.stringify(text)}\r\n`);
  if (text.includes("exit")) process.exit(7);
});
