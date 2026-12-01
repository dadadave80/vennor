import { readFile } from "node:fs/promises";
import { join } from "node:path";

// Snapshot the exact download with the four replay pages, including its original file digest.
export const dynamic = "force-static";

export async function GET() {
  const bytes = await readFile(join(process.cwd(), "public", "evidence.json"));
  return new Response(new Uint8Array(bytes), {
    headers: {
      "Content-Type": "application/json",
      "Content-Disposition": 'attachment; filename="vennor-replay-benchmark.json"',
    },
  });
}
