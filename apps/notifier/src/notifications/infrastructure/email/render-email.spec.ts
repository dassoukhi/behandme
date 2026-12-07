import { describe, expect, it } from "vitest";
import {
  EMAIL_COPY,
  emailContent,
  emailContext,
  type EmailContent,
} from "../../domain/email.js";
import { render } from "../../domain/notification.js";
import * as templates from "../../domain/templates.js";
import { renderEmail } from "./BehyndmeEmail.js";
import { LOGO_SIZE } from "./logo.js";
import { COLORS } from "./theme.js";
import { OCCURRED_AT, PEOPLE, SAMPLE } from "../../testing/email-samples.js";

// Every notification's e-mail, in both languages: what each one must and must not hold.
const context = emailContext(PEOPLE, "Europe/Paris", OCCURRED_AT);
const cases = Object.entries(templates).flatMap(([name, template]) =>
  (["fr", "en"] as const).map((language) => {
    const draft = template(SAMPLE);
    const content = emailContent(
      render(draft, language),
      draft.email,
      context,
      context.firstName(draft.userId),
      language,
    );
    return { name: `${name} (${language})`, content };
  }),
);

describe.each(cases)("$name", ({ content }) => {
  const email = renderEmail(content);

  it("hides no text and avoids unsubscribe wording, which Gmail files under Promotions", () => {
    expect(email.html).not.toMatch(/display:\s*none/i);
    expect(email.html).not.toMatch(/\u200c/);
    expect(`${email.html} ${email.text}`).not.toMatch(
      /ne plus recevoir|unsubscribe|se désabonner|stop these/i,
    );
  });

  it("holds no link and loads nothing: its one image is the logo sent with it", () => {
    expect(email.html).not.toMatch(/href=/i);
    expect(email.html).not.toMatch(/https?:\/\//i);
    expect(email.html).not.toMatch(/url\(/i);
    expect([...email.html.matchAll(/src="([^"]*)"/g)].map((m) => m[1])).toEqual(
      ["cid:logo"],
    );
  });

  it("says BehyndMe never sends a link nor asks for the phrase, in HTML and in text", () => {
    const copy = EMAIL_COPY[content.language];
    expect(email.html).toContain(escapeHtml(copy.noLinks));
    expect(email.text).toContain(copy.noLinks);
    expect(email.text).toContain(copy.openApp);
  });

  it("carries the security badge only on critical alerts", () => {
    const badge = EMAIL_COPY[content.language].securityAlert;
    expect(email.html.includes(`>${badge}<`)).toBe(content.critical);
  });

  it("writes the greeting and every paragraph in both versions", () => {
    const greeting = EMAIL_COPY[content.language].greeting(
      content.greetingName,
    );
    expect(email.text).toContain(greeting);
    for (const paragraph of content.paragraphs) {
      expect(email.text).toContain(paragraph);
      expect(email.html).toContain(escapeHtml(paragraph));
    }
    expect(email.subject).toBe(content.subject);
    expect(email.html).toContain(`<html lang="${content.language}"`);
  });
});

describe("renderEmail", () => {
  const base: EmailContent = {
    language: "fr",
    critical: false,
    subject: "Sujet",
    greetingName: null,
    paragraphs: ["Texte."],
    facts: [],
  };

  it("escapes what a person could write in their name", () => {
    const email = renderEmail({
      ...base,
      greetingName: '<img src=x onerror="alert(1)">',
      paragraphs: ["<script>alert(1)</script> vous a ajouté."],
      facts: [{ label: "Demandée par", value: "<b>Sam</b>" }],
    });
    expect(email.html).not.toContain("<script>");
    expect(email.html).not.toContain("<img src=x");
    expect(email.html).not.toContain("<b>Sam</b>");
    expect(email.html).toContain("&lt;script&gt;");
  });

  it("greets without a name when there is none", () => {
    expect(renderEmail(base).text).toContain("Bonjour,");
    expect(renderEmail({ ...base, greetingName: "Alex" }).text).toContain(
      "Bonjour Alex,",
    );
  });

  it("lists the facts in the text version, label then value", () => {
    const text = renderEmail({
      ...base,
      facts: [{ label: "Annulation possible jusqu'au", value: "jeudi" }],
    }).text;
    expect(text).toContain("Annulation possible jusqu'au : jeudi");
    expect(
      renderEmail({
        ...base,
        language: "en",
        facts: [{ label: "Can be cancelled until", value: "Thursday" }],
      }).text,
    ).toContain("Can be cancelled until: Thursday");
  });

  it("is light only, in the app's colors", () => {
    const html = renderEmail({ ...base, critical: true }).html;
    expect(html).toContain('<meta name="color-scheme" content="light"/>');
    expect(html).not.toMatch(/prefers-color-scheme|light dark/);
    // The ivory background, the white card, the title in ink, the badge in red.
    expect(html).toContain('<body style="background-color:#F7F5F0">');
    expect(html).toContain(
      '<td class="bm-pad" style="background-color:#FFFFFF;border:1px solid #ECEDED;border-radius:16px;padding:32px">',
    );
    expect(html).toMatch(/<h1 style="[^"]*;color:#171B22">Sujet</);
    expect(html).toMatch(/color:#B91C1C">Alerte/);
    // None of the former dark theme's colors is left.
    expect(html).not.toMatch(/#131A24|#1B2432|#E2C275|#F8FAFC|#94A3B8/i);
  });

  it("writes what happened in ink and the explanations in grey", () => {
    const html = renderEmail({
      ...base,
      paragraphs: ["Fait.", "Explication."],
    }).html;
    expect(html).toMatch(/color:#171B22[^>]*>Fait\.</);
    expect(html).toMatch(/color:#5C6370[^>]*>Explication\.</);
  });

  it("lets Gmail's dark mode darken it: no blend, no gradient, every text readable on its ground", () => {
    const html = renderEmail({ ...base, critical: true }).html;
    expect(html).not.toMatch(/mix-blend-mode|gradient|u \+ \.body/);
    for (const [text, ground] of [
      [COLORS.ink, COLORS.surface],
      [COLORS.muted, COLORS.surface],
      [COLORS.danger, COLORS.dangerSoft],
      [COLORS.ink, COLORS.canvas],
      [COLORS.muted, COLORS.canvas],
      [COLORS.accent, COLORS.canvas],
    ]) {
      expect(contrast(text, ground)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("shows the gold logo and name as one image, which says BehyndMe when images are off", () => {
    const html = renderEmail(base).html;
    expect(html).toContain(
      `<img src="cid:logo" width="${LOGO_SIZE.width}" height="${LOGO_SIZE.height}" alt="BehyndMe"`,
    );
    expect(html).not.toContain(">BehyndMe<");
  });

  it("shows the logo from a data URL in a preview", () => {
    expect(renderEmail(base, "data:image/png;base64,AAAA").html).toContain(
      'src="data:image/png;base64,AAAA"',
    );
  });
});

/** WCAG contrast ratio of two #RRGGBB colors. */
function contrast(a: string, b: string): number {
  const luminance = (hex: string) => {
    const linear = (i: number) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * linear(1) + 0.7152 * linear(3) + 0.0722 * linear(5);
  };
  const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (high + 0.05) / (low + 0.05);
}

/** As React writes text into HTML. */
function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;");
}
