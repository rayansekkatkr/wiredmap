import type { ServiceCategory } from "../types.js";

/** Packages that mean "this app talks to something outside itself". */
const SERVICES: { match: RegExp; label: string; category: ServiceCategory }[] = [
  { match: /^resend$/, label: "Resend", category: "email" },
  { match: /^nodemailer$/, label: "Nodemailer (SMTP)", category: "email" },
  { match: /^@sendgrid\/mail$/, label: "SendGrid", category: "email" },
  { match: /^postmark$/, label: "Postmark", category: "email" },
  { match: /^stripe$/, label: "Stripe", category: "payments" },
  { match: /^@stripe\/stripe-js$/, label: "Stripe (browser)", category: "payments" },
  { match: /^openai$/, label: "OpenAI", category: "ai" },
  { match: /^@anthropic-ai\/sdk$/, label: "Anthropic", category: "ai" },
  { match: /^@mistralai\/mistralai$/, label: "Mistral", category: "ai" },
  { match: /^@google\/(generative-ai|genai)$/, label: "Google Gemini", category: "ai" },
  { match: /^@clerk\//, label: "Clerk", category: "auth" },
  { match: /^next-auth(\/|$)/, label: "NextAuth", category: "auth" },
  { match: /^@auth\//, label: "Auth.js", category: "auth" },
  { match: /^@supabase\//, label: "Supabase", category: "database" },
  { match: /^firebase(-admin)?(\/|$)/, label: "Firebase", category: "database" },
  { match: /^pg$/, label: "PostgreSQL (pg)", category: "database" },
  { match: /^mysql2(\/|$)/, label: "MySQL", category: "database" },
  { match: /^mongoose$/, label: "MongoDB (Mongoose)", category: "database" },
  { match: /^mongodb$/, label: "MongoDB", category: "database" },
  { match: /^redis$|^ioredis$|^@upstash\/redis$/, label: "Redis", category: "database" },
  { match: /^@vercel\/postgres$/, label: "Vercel Postgres", category: "database" },
  { match: /^@vercel\/analytics(\/|$)/, label: "Vercel Analytics", category: "analytics" },
  { match: /^@vercel\/speed-insights(\/|$)/, label: "Vercel Speed Insights", category: "analytics" },
  { match: /^posthog-(js|node)(\/|$)/, label: "PostHog", category: "analytics" },
  { match: /^@aws-sdk\//, label: "AWS", category: "storage" },
  { match: /^@vercel\/blob$/, label: "Vercel Blob", category: "storage" },
  { match: /^cloudinary$/, label: "Cloudinary", category: "storage" },
  { match: /^@sentry\//, label: "Sentry", category: "monitoring" },
  { match: /^twilio$/, label: "Twilio", category: "messaging" },
];

const VALIDATION = /^(zod|yup|joi|valibot|superstruct)(\/|$)/;

export function serviceFor(pkg: string): { id: string; label: string; category: ServiceCategory } | null {
  const hit = SERVICES.find((service) => service.match.test(pkg));
  return hit ? { id: `service:${hit.label}`, label: hit.label, category: hit.category } : null;
}

export function validationFor(pkg: string): string | null {
  return VALIDATION.test(pkg) ? `validation:${pkg.split("/")[0]}` : null;
}
