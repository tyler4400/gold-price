import { Bell } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { PriceAlertModal, type AlertModalTab } from "@/components/price-alert-modal";

export function PriceAlertButton({
  currentPrice,
  priceDate,
}: {
  currentPrice?: number;
  priceDate?: string;
}) {
  const [open, setOpen] = useState(false);
  const [initialTab, setInitialTab] = useState<AlertModalTab>("subscribe");

  // Support deep link /?action=manage or /?action=subscribe from notification emails.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const action = params.get("action");
    if (action === "manage" || action === "subscribe") {
      setInitialTab(action);
      setOpen(true);
      params.delete("action");
      const rest = params.toString();
      window.history.replaceState(null, "", `${window.location.pathname}${rest ? `?${rest}` : ""}`);
    }
  }, []);

  return (
    <>
      <Button
        type="button"
        className="alert-trigger-btn"
        onClick={() => {
          setInitialTab("subscribe");
          setOpen(true);
        }}
      >
        <Bell aria-hidden="true" />
        设到价提醒
      </Button>
      <PriceAlertModal
        open={open}
        initialTab={initialTab}
        currentPrice={currentPrice}
        priceDate={priceDate}
        onClose={() => setOpen(false)}
      />
    </>
  );
}
