import Link from "next/link";

export default function Home() {
  return <Link href="/blog/hello" onClick={() => fetch("/api/posts", { method: "POST" })}>Read</Link>;
}
