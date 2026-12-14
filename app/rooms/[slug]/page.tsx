import { redirect } from "next/navigation";

export default async function RoomPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  redirect(`/?tab=rooms&room=${encodeURIComponent(slug)}`);
}
