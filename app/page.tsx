import { Suspense } from "react";
import AppShell from "@/components/shell/AppShell";

export default function Home() {
  return (
    <Suspense fallback={<main style={{ padding: 24 }}>Loading AI Office…</main>}>
      <AppShell />
    </Suspense>
  );
}
