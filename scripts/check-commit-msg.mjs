#!/usr/bin/env node
import { readFileSync } from "node:fs";

const file = process.argv[2];
if (!file) process.exit(0);

const firstLine = readFileSync(file, "utf8").split(/\r?\n/)[0]?.trim() ?? "";
if (!firstLine || firstLine.startsWith("Merge ") || firstLine.startsWith("Revert ")) {
  process.exit(0);
}

const pattern = /^(feat|fix|chore|docs|refactor|test|ci|build|perf|style)(\([a-z0-9._/-]+\))?!?: .{1,100}$/;
if (!pattern.test(firstLine)) {
  console.error(`Invalid commit message: "${firstLine}"`);
  console.error("Expected Conventional Commits format: <type>(optional-scope): <subject>");
  console.error("Allowed types: feat, fix, chore, docs, refactor, test, ci, build, perf, style");
  process.exit(1);
}
