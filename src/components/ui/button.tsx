import { Children, cloneElement, isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { Button as AstryxButton } from "@astryxdesign/core/Button";

type Props = ComponentProps<"button"> & {
  variant?: "default" | "outline" | "ghost";
  size?: "default" | "icon" | "icon-sm";
  asChild?: boolean;
};

function splitChildren(children: ReactNode) {
  let label = "";
  let icon: ReactNode;
  Children.forEach(children, (child) => {
    if (typeof child === "string" || typeof child === "number") label += String(child);
    else if (isValidElement(child) && !icon) icon = child;
  });
  return { label: label.trim(), icon };
}

export function Button({ className, variant = "default", size = "default", asChild = false, children, disabled, type, ...props }: Props) {
  if (asChild && isValidElement(children)) {
    const child = children as ReactElement<{ className?: string; children?: ReactNode }>;
    const { label, icon } = splitChildren(child.props.children);
    const href = (child.props as { href?: string }).href;
    if (href && label) {
      return (
        <AstryxButton
          label={label}
          icon={icon}
          href={href}
          target={(child.props as { target?: string }).target}
          rel={(child.props as { rel?: string }).rel}
          variant={variant === "default" ? "primary" : variant === "outline" ? "secondary" : "ghost"}
          className={className}
          aria-label={(child.props as { "aria-label"?: string })["aria-label"]}
        />
      );
    }
    return cloneElement(child, { className: [child.props.className, className, "astryx-link-button"].filter(Boolean).join(" ") });
  }
  const { label, icon } = splitChildren(children);
  const ariaLabel = props["aria-label"];
  return (
    <AstryxButton
      {...props}
      type={type === "submit" || type === "reset" ? type : "button"}
      label={label || ariaLabel || "按钮"}
      icon={icon}
      isIconOnly={!label && Boolean(icon)}
      isDisabled={disabled}
      variant={variant === "default" ? "primary" : variant === "outline" ? "secondary" : "ghost"}
      size={size === "default" ? "md" : "sm"}
      className={className}
    />
  );
}
