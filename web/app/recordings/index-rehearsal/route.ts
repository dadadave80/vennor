import rehearsal from "../../../../evidence/index-rehearsal.json";
export const dynamic = "force-static";
export function GET() {
  return Response.json(rehearsal, {
    headers: { "Content-Disposition": 'attachment; filename="vennor-index-rehearsal.json"' },
  });
}
