import { solverBoardRequest } from "@/lib/solver-board-http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function GET(request: Request) { return solverBoardRequest(request); }
export function POST(request: Request) { return solverBoardRequest(request); }
