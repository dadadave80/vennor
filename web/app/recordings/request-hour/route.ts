import summary from "./recording.json";

export const dynamic = "force-static";

export function GET() {
  return Response.json(summary, {
    headers: { "Content-Disposition": 'attachment; filename="vennor-synthetic-request-hour.json"' },
  });
}
