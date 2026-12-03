"use client";
import { useEffect, useState } from "react";
import { servedDeployment } from "@/lib/served-deployment";

/** The footer's network line, named from the served manifest so a local fork never reads as the public testnet. */
export function FooterNetwork() {
  const [name, setName] = useState("Unichain Sepolia testnet");
  useEffect(() => {
    let live = true;
    void servedDeployment().then((d) => {
      if (live && d && !d.publicNetwork) setName(d.environment || "Local fork");
    });
    return () => {
      live = false;
    };
  }, []);
  return <>{name}</>;
}
