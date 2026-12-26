import type { ComponentProps } from "react";
import { Card as AstryxCard } from "@astryxdesign/core/Card";

export function Card({ className, children, ...props }: ComponentProps<"div">) {
  return (
    <AstryxCard className={className} {...props}>
      {children}
    </AstryxCard>
  );
}
export function CardHeader({ className, ...props }: ComponentProps<"div">) {
  return <div className={className} {...props} />;
}
export function CardTitle({ className, ...props }: ComponentProps<"h2">) {
  return <h2 className={className} {...props} />;
}
export function CardDescription({ className, ...props }: ComponentProps<"p">) {
  return <p className={className} {...props} />;
}
export function CardContent({ className, ...props }: ComponentProps<"div">) {
  return <div className={className} {...props} />;
}
