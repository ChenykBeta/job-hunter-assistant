import assert from "node:assert/strict";
import test from "node:test";
import { parseFactsFromText, tailorResume } from "../src/domain/assistant.ts";
import type { ResumeProfile } from "../src/domain/types.ts";

test("resume tailoring only uses supplied facts", () => {
  const profile: ResumeProfile = {
    id: "resume_1",
    title: "基础简历",
    baseFacts: parseFactsFromText(
      "React TypeScript 项目：实现统一收件箱和本地提醒\n熟悉 SQL 和前端工程化"
    ),
    createdAt: "2026-06-23T08:00:00.000Z",
    updatedAt: "2026-06-23T08:00:00.000Z"
  };

  const result = tailorResume(
    profile,
    "要求熟悉 React、TypeScript、Kubernetes，负责前端工程化。",
    "前端开发实习生"
  );

  assert.match(result.version.content, /React TypeScript 项目/);
  assert.match(result.version.content, /Kubernetes/);
  assert.match(result.version.content, /未自动编写/);
  assert.doesNotMatch(result.version.content, /熟悉 Kubernetes/);
});
