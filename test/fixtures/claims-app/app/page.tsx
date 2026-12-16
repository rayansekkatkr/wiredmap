"use client";
import Link from "next/link";

const verb = () => "PUT";

export default function Home() {
  return (
    <nav>
      <Link href="/blog/hello">Post</Link>
      <button onClick={() => fetch("/api/items")}>List</button>
      <button onClick={() => fetch("/api/items", { method: "POST" })}>Add</button>
      <button onClick={() => fetch("/api/items", { method: verb() })}>Change</button>
    </nav>
  );
}
