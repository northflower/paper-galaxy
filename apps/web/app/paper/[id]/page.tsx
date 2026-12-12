import { ErrorBoundary } from "@/components/ErrorBoundary";
import { PaperReader } from "@/components/reader/PaperReader";

export default async function PaperPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ focus?: string }>;
}) {
  const { id } = await params;
  const { focus } = await searchParams;
  return (
    <ErrorBoundary label="论文阅读器">
      <PaperReader id={id} focusRef={focus} />
    </ErrorBoundary>
  );
}
