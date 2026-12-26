import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@/components/ui/button";
import { LoaderCircle, RefreshCw } from "lucide-react";

export function Loading({ children }: { children: string }) {
  return (
    <p role="status" className="ax-status">
      <LoaderCircle size={16} className="ax-spin" aria-hidden="true" />
      {children}
    </p>
  );
}
export function RequestError({ message, retry }: { message: string; retry: () => void }) {
  return (
    <div role="alert" className="ax-request-error">
      <Banner status="error" title={message} />
      <Button variant="outline" onClick={retry}>
        <RefreshCw aria-hidden="true" />
        重试
      </Button>
    </div>
  );
}
