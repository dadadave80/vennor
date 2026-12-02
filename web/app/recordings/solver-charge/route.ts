import controls from "./recording.json";

export const dynamic = "force-static";

export function GET() {
  return Response.json(controls, {
    headers: { "Content-Disposition": 'attachment; filename="vennor-synthetic-controls.json"' },
  });
}
