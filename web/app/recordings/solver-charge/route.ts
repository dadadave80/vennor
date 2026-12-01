import controls from "../../../../research/results/controls.json";

export const dynamic = "force-static";

export function GET() {
  return Response.json(controls.synthetic, {
    headers: { "Content-Disposition": 'attachment; filename="vennor-synthetic-controls.json"' },
  });
}
