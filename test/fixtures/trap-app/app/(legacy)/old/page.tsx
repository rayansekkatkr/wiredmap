export default async function OldPage() {
  const Lazy = await import("@/lib/lazy-target");
  const pick = await import(`@/lib/${process.env.PICK}`);
  await fetch("/api/orders", { method: "POST" });
  await fetch(`/api/${process.env.WHICH}`);
  await fetch("https://api.example.com/v1/items?token=secret");
  return [Lazy, pick];
}
