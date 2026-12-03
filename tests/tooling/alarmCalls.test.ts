// Every Durable Object alarm goes through one scheduler that floors, backs off, spaces wake-ups at least
// 2 s apart and checks the kill switch (RoomDurableObject.scheduleAlarm). A setAlarm() anywhere else can
// loop and bill without those limits, so this fails CI if a direct call appears outside the methods
// below. It reads names, not types, so `storage["setAlarm"]` or an aliased method would slip past: don't.
// To allow a new call, route it through the scheduler instead, or add it below saying what bounds it.
// TypeScript 7 ships no in-process compiler API, so this parses through its (unstable) API server: every
// file under src must belong to one of the tsconfig projects below, or the scan throws rather than skip it.
import { readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Node } from "typescript/unstable/ast";
import {
  isCallExpression,
  isConstructorDeclaration,
  isFunctionDeclaration,
  isMethodDeclaration,
  isPropertyAccessExpression,
} from "typescript/unstable/ast/is";
import { API } from "typescript/unstable/sync";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SRC = join(ROOT, "src");
const PROJECTS = ["tsconfig.app.json", "tsconfig.worker.json"].map((config) => join(ROOT, config));

/** "file#method" → the alarm calls it may make. */
const ALLOWED: Record<string, string[]> = {
  "worker/roomObject.ts#scheduleAlarm": ["setAlarm", "deleteAlarm"],
  "worker/roomObject.ts#destroy": ["deleteAlarm"],
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sourceFiles(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : [],
  );
}

/** The name of the method or function a node sits in, or "constructor" / "<top level>". */
function enclosing(node: Node): string {
  for (let n = node.parent; n; n = n.parent) {
    if (isConstructorDeclaration(n)) return "constructor";
    if ((isMethodDeclaration(n) || isFunctionDeclaration(n)) && n.name) return n.name.getText();
  }
  return "<top level>";
}

function alarmCalls() {
  const found: string[] = [];
  const api = new API({ cwd: ROOT });
  try {
    const projects = api.updateSnapshot({ openProjects: PROJECTS }).getProjects();
    for (const file of sourceFiles(SRC)) {
      const source = projects.map((p) => p.program.getSourceFile(file)).find((sf) => sf !== undefined);
      if (!source) throw new Error(`${file} is in no tsconfig project, so it can't be scanned for alarm calls`);
      const visit = (node: Node): void => {
        if (isCallExpression(node) && isPropertyAccessExpression(node.expression)) {
          const name = node.expression.name.text;
          if (name === "setAlarm" || name === "deleteAlarm") found.push(`${relative(SRC, file).split(sep).join("/")}#${enclosing(node)}: ${name}`);
        }
        node.forEachChild(visit);
      };
      visit(source);
    }
  } finally {
    api.close();
  }
  return found;
}

describe("Durable Object alarms", () => {
  it("are only set or cleared by the allowed methods", () => {
    const stray = alarmCalls().filter((call) => {
      const [where, name] = call.split(": ");
      return !ALLOWED[where]?.includes(name);
    });
    expect(stray, "Schedule alarms through RoomDurableObject.scheduleAlarm (see tests/tooling/alarmCalls.test.ts)").toEqual([]);
  });

  it("finds the calls it is guarding (so a refactor can't make this test pass vacuously)", () => {
    expect(alarmCalls()).toContain("worker/roomObject.ts#scheduleAlarm: setAlarm");
  });
});
