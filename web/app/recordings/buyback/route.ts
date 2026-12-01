import receipt from "../../../../evidence/buyback-rehearsal.json";

export const dynamic = "force-static";

export function GET() {
  return Response.json(receipt, {
    headers: { "Content-Disposition": 'attachment; filename="vennor-buyback-rehearsal.json"' },
  });
}
