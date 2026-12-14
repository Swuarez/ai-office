import Link from "next/link";

export default function Home() {
  return (
    <main className="mx-auto max-w-2xl p-8">
      <h1 className="text-3xl font-semibold">AI Office</h1>
      <p className="mt-2 text-neutral-400">
        Local AI office — Coding, Content, and Research rooms coming in M1.
      </p>
      <p className="mt-6">
        <Link href="/settings" className="text-sky-400 underline">
          Settings
        </Link>
      </p>
    </main>
  );
}
