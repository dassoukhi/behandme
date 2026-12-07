import type { CSSProperties, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  EMAIL_COPY,
  type EmailContent,
  type EmailFact,
} from "../../domain/email.js";
import { LOGO_SIZE } from "./logo.js";
import { COLORS, SANS, SERIF } from "./theme.js";

// The BehyndMe e-mail, in the app's light theme: the gold logo and name (one image) on the ivory background, a white
// card with the notification (greeting, its text, the key facts such as a deadline, and a
// box that says to open the app: never a link), and the reasons for the e-mail under a fine rule. Tables and inline styles,
// as e-mail clients ignore most modern CSS; React escapes every text it writes, so a name cannot inject
// markup. No hidden text (no preheader filler) and no unsubscribe wording: Gmail reads both as marketing
// and files the e-mail under Promotions, where a security alert must not end up.

/** Content-ID of the logo sent inline with each e-mail: the HTML shows it as `cid:logo`. */
export const LOGO_CONTENT_ID = "logo";

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

/**
 * @param logoSrc `cid:logo` in a sent e-mail (the logo travels with it, nothing is fetched); a data
 *   URL in a preview, as browsers do not read `cid:`.
 */
export function renderEmail(
  content: EmailContent,
  logoSrc = `cid:${LOGO_CONTENT_ID}`,
): RenderedEmail {
  const markup = renderToStaticMarkup(
    <BehyndmeEmail content={content} logoSrc={logoSrc} />,
  );
  return {
    subject: content.subject,
    html: `<!DOCTYPE html>${markup}`,
    text: plainText(content),
  };
}

function plainText(content: EmailContent): string {
  const copy = EMAIL_COPY[content.language];
  const colon = content.language === "fr" ? " : " : ": ";
  return [
    "BehyndMe",
    ...(content.critical ? [copy.securityAlert.toUpperCase()] : []),
    content.subject,
    copy.greeting(content.greetingName),
    ...content.paragraphs,
    ...(content.facts.length > 0
      ? [content.facts.map((f) => `${f.label}${colon}${f.value}`).join("\n")]
      : []),
    copy.openApp,
    `--\n${content.critical ? copy.why.critical : copy.why.regular}\n${copy.noLinks}`,
  ].join("\n\n");
}

// One theme, light: the e-mail says so, so that Apple Mail does not repaint it. Gmail's app darkens every e-mail in
// dark mode, whatever the sender says: it inverts each color's lightness and keeps its hue, which turns this one into
// a readable dark e-mail, so nothing counters it. It leaves images alone: the logo's gold reads on both grounds
// (scripts/email-logo.mjs). Narrow screens get less padding.
const CSS = `
:root { color-scheme: light; supported-color-schemes: light; }
body { margin: 0; padding: 0; -webkit-text-size-adjust: 100%; }
@media (max-width: 600px) {
  .bm-outer { padding: 16px 8px !important; }
  .bm-pad { padding-left: 24px !important; padding-right: 24px !important; }
}
`;

const presentation = {
  role: "presentation",
  cellPadding: 0,
  cellSpacing: 0,
  border: 0,
} as const;

/** A box with a 1 px border: as wide as its container, or as its content with `fit`. */
function Frame({
  line,
  background,
  radius,
  padding,
  fit = false,
  className,
  style,
  children,
}: {
  line: string;
  background: string;
  radius: number;
  padding: string;
  fit?: boolean;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  return (
    // Separate borders: collapsed ones ignore the radius.
    <table
      {...presentation}
      width={fit ? undefined : "100%"}
      style={{ borderCollapse: "separate", ...style }}
    >
      <tbody>
        <tr>
          <td
            className={className}
            style={{
              backgroundColor: background,
              border: `1px solid ${line}`,
              borderRadius: radius,
              padding,
            }}
          >
            {children}
          </td>
        </tr>
      </tbody>
    </table>
  );
}

function BehyndmeEmail({
  content,
  logoSrc,
}: {
  content: EmailContent;
  logoSrc: string;
}) {
  const copy = EMAIL_COPY[content.language];
  const text: CSSProperties = {
    fontFamily: SANS,
    fontSize: 16,
    lineHeight: "24px",
    color: COLORS.ink,
  };
  return (
    <html lang={content.language} dir="ltr">
      <head>
        <meta httpEquiv="Content-Type" content="text/html; charset=UTF-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="color-scheme" content="light" />
        <meta name="supported-color-schemes" content="light" />
        <meta name="x-apple-disable-message-reformatting" />
        <title>{content.subject}</title>
        <style dangerouslySetInnerHTML={{ __html: CSS }} />
      </head>
      <body style={{ backgroundColor: COLORS.canvas }}>
        <table
          {...presentation}
          width="100%"
          style={{ backgroundColor: COLORS.canvas }}
        >
          <tbody>
            <tr>
              <td
                align="center"
                className="bm-outer"
                style={{ padding: "32px 16px" }}
              >
                <table {...presentation} width="100%" style={{ maxWidth: 560 }}>
                  <tbody>
                    <tr>
                      <td style={{ padding: "0 8px 20px" }}>
                        <Brand logoSrc={logoSrc} />
                      </td>
                    </tr>
                    <tr>
                      <td>
                        <Frame
                          line={COLORS.border}
                          background={COLORS.surface}
                          radius={16}
                          padding="32px"
                          className="bm-pad"
                        >
                          {content.critical && (
                            <SecurityBadge label={copy.securityAlert} />
                          )}
                          <h1
                            style={{
                              margin: "0 0 20px",
                              fontFamily: SANS,
                              fontWeight: 500,
                              fontSize: 24,
                              lineHeight: "30px",
                              color: COLORS.ink,
                            }}
                          >
                            {content.subject}
                          </h1>
                          <p style={{ ...text, margin: "0 0 16px" }}>
                            {copy.greeting(content.greetingName)}
                          </p>
                          {content.paragraphs.map((paragraph, i) => (
                            <p
                              key={i}
                              style={{
                                ...text,
                                margin: "0 0 16px",
                                // The first paragraph says what happened; the others explain.
                                color: i === 0 ? COLORS.ink : COLORS.muted,
                              }}
                            >
                              {paragraph}
                            </p>
                          ))}
                          {content.facts.length > 0 && (
                            <Facts facts={content.facts} />
                          )}
                          <Frame
                            line={COLORS.accentLine}
                            background={COLORS.canvas}
                            radius={12}
                            padding="14px 16px"
                            style={{ marginTop: 8 }}
                          >
                            <div
                              style={{
                                ...text,
                                fontSize: 15,
                                lineHeight: "22px",
                              }}
                            >
                              {copy.openApp}
                            </div>
                          </Frame>
                        </Frame>
                      </td>
                    </tr>
                    <tr>
                      <td style={{ paddingTop: 24 }}>
                        <table {...presentation} width="100%">
                          <tbody>
                            <tr>
                              <td
                                className="bm-pad"
                                style={{
                                  borderTop: `1px solid ${COLORS.rule}`,
                                  padding: "20px 8px 0",
                                  fontFamily: SANS,
                                  fontSize: 13,
                                  lineHeight: "20px",
                                  color: COLORS.muted,
                                }}
                              >
                                <p style={{ margin: "0 0 8px" }}>
                                  {content.critical
                                    ? copy.why.critical
                                    : copy.why.regular}
                                </p>
                                <p style={{ margin: 0 }}>{copy.noLinks}</p>
                              </td>
                            </tr>
                          </tbody>
                        </table>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </td>
            </tr>
          </tbody>
        </table>
      </body>
    </html>
  );
}

/**
 * The symbol and the name in gold, one image (the app's title font is not loaded). With images off, the alternative
 * text says BehyndMe in gold.
 */
function Brand({ logoSrc }: { logoSrc: string }) {
  return (
    // fetchPriority "low" keeps React from adding a <link rel="preload"> for it to the head (an e-mail holds
    // no link).
    <img
      src={logoSrc}
      width={LOGO_SIZE.width}
      height={LOGO_SIZE.height}
      alt="BehyndMe"
      fetchPriority="low"
      style={{
        display: "block",
        border: 0,
        outline: "none",
        fontFamily: SERIF,
        fontSize: 24,
        lineHeight: "30px",
        color: COLORS.accent,
      }}
    />
  );
}

/** The key facts, one under the other (label, then value), between hairlines: it reads on a phone. */
function Facts({ facts }: { facts: EmailFact[] }) {
  const line = `1px solid ${COLORS.border}`;
  return (
    <table
      {...presentation}
      width="100%"
      style={{ margin: "8px 0 16px", borderBottom: line }}
    >
      <tbody>
        {facts.map((fact, i) => (
          <tr key={i}>
            <td style={{ borderTop: line, padding: "10px 0" }}>
              <div
                style={{
                  fontFamily: SANS,
                  fontSize: 12,
                  lineHeight: "18px",
                  fontWeight: 600,
                  letterSpacing: "0.6px",
                  textTransform: "uppercase",
                  color: COLORS.muted,
                }}
              >
                {fact.label}
              </div>
              <div
                style={{
                  fontFamily: SANS,
                  fontSize: 16,
                  lineHeight: "24px",
                  fontWeight: 500,
                  color: COLORS.ink,
                }}
              >
                {fact.value}
              </div>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** The badge of a critical alert: the label in red on soft red, as the app's danger pill. */
function SecurityBadge({ label }: { label: string }) {
  return (
    <Frame
      line={COLORS.dangerLine}
      background={COLORS.dangerSoft}
      radius={999}
      padding="4px 12px"
      fit
      style={{ marginBottom: 16 }}
    >
      <div
        style={{
          fontFamily: SANS,
          fontSize: 12,
          lineHeight: "18px",
          fontWeight: 600,
          letterSpacing: "0.6px",
          textTransform: "uppercase",
          color: COLORS.danger,
        }}
      >
        {label}
      </div>
    </Frame>
  );
}
