"use client";
import { useEffect, useState } from "react";
import { addressUrl, sourceUrl } from "@/lib/chain";
import { servedDeployment } from "@/lib/served-deployment";

/**
 * Links to the served hook, read from the manifest the app serves. A fork or other operator-selected deployment is
 * not on the public explorer, so it gets no links rather than links to the wrong contract.
 */
export function FooterHookLinks() {
  const [hook, setHook] = useState<string>();
  useEffect(() => {
    let live = true;
    void servedDeployment().then((d) => {
      if (live && d?.publicNetwork) setHook(d.hook);
    });
    return () => {
      live = false;
    };
  }, []);
  if (!hook) return null;
  return (
    <>
      <a href={sourceUrl(hook)}>Hook source</a>
      <a href={addressUrl(hook)}>Hook on Blockscout</a>
    </>
  );
}
