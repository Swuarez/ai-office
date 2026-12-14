import Link from "next/link";

export default function Home() {
  return (
    <main className="mx-auto max-w-2xl p-8">
      <h1 className="text-3xl font-semibold">AI Office</h1>
      <p className="mt-2 text-neutral-400">
        Local AI office. Rooms arrive with the task board in M1.
      </p>
      <ul className="mt-6 space-y-2">
        {["Coding", "Content", "Research"].map((room) => (
          <li key={room} className="rounded border border-neutral-800 px-4 py-3 text-neutral-300">
            {room}
          </li>
        ))}
      </ul>
      <p className="mt-6">
        <Link href="/settings" className="text-sky-400 underline">
          Settings
        </Link>
      </p>
    </main>
  );
}
