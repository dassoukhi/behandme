// Colors and fonts of the e-mails: the app's light theme (ivory and white, ink, dark gold), copied from
// behindMe/theme/tokens.js. The repos share no code: keep them in step by hand. E-mail clients take no
// translucent colors reliably, so the app's rgba hairlines and soft fills are given here as the solid color
// they make on the card.

export const COLORS = {
  canvas: "#F7F5F0", // the e-mail's background, and the "open the app" box
  surface: "#FFFFFF", // the card
  border: "#ECEDED", // the card's border, the hairlines between facts (ink at 8 % on the card)
  rule: "#E5E4E0", // the footer's rule (ink at 8 % on the background)
  accent: "#845D0E", // the name, when the logo image is off
  accentLine: "#D8BC81", // the border of the "open the app" box (gold at 55 % on the card)
  ink: "#171B22", // the title, the greeting, the key facts
  muted: "#5C6370", // explanations, fact labels, the footer
  danger: "#B91C1C", // the security badge
  dangerSoft: "#FDECEC", // its background (red at 10 % on the card)
  dangerLine: "#E7B0B0", // its border (red at 35 % on the card)
};

// No web font is loaded (nothing remote): Avenir Next stands in for Jost on iPhones and Macs, Helvetica or Arial
// elsewhere. Georgia only writes the name when the logo image is off.
export const SERIF = `Georgia, "Times New Roman", serif`;
export const SANS = `Jost, "Avenir Next", Avenir, "Helvetica Neue", Helvetica, Arial, sans-serif`;
