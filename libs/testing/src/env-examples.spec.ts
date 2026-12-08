import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The example env files are in git: the real values go in the ignored files (deploy/vm/env/, .env, .env.<service>).

const root = join(import.meta.dirname, "../../..");
const serverExamples = "deploy/vm/env-example";
const PLACEHOLDER = /<password>|your-|change-me/;
const PUBLIC = ["API_DOMAIN", "NODE_ENV"];
const SECRET = /(KEY|KEY_ID|SECRET|TOKEN|PASSWORD|DATABASE_URL)$/;

/** The names set to something else than nothing or a placeholder: never the values, which a log would keep. */
function filledIn(
  text: string,
  isChecked: (name: string, commented: boolean) => boolean,
): string[] {
  return [
    ...text.matchAll(
      /^[ \t]*(#?)[ \t]*(?:export[ \t]+)?([A-Z][A-Z0-9_]*)[ \t]*=[ \t]*(.*)$/gm,
    ),
  ]
    .filter(([, comment, name, value]) => {
      const bare = value.replace(/["']/g, "").trim();
      return (
        isChecked(name, comment === "#") &&
        bare !== "" &&
        !PLACEHOLDER.test(bare)
      );
    })
    .map(([, , name]) => name);
}

describe("example env files", () => {
  it.each(readdirSync(join(root, serverExamples)))(
    "%s of the server holds no real value",
    (file) => {
      const text = readFileSync(join(root, serverExamples, file), "utf8");
      expect(
        filledIn(
          text,
          (name, commented) =>
            SECRET.test(name) || (!commented && !PUBLIC.includes(name)),
        ),
      ).toEqual([]);
    },
  );

  it(".env.example holds no real secret", () => {
    const text = readFileSync(join(root, ".env.example"), "utf8");
    expect(filledIn(text, (name) => SECRET.test(name))).toEqual([]);
  });

  it("sees a key that was filled in, commented or quoted", () => {
    const text =
      'A_KEY=\nB_KEY=abc\n# C_SECRET="abc"\nDATABASE_URL=postgresql://u:<password>@host/db\n';
    expect(filledIn(text, (name) => SECRET.test(name))).toEqual([
      "B_KEY",
      "C_SECRET",
    ]);
  });
});
