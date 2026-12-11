import { cn } from "cn"

function Skeleton({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="skeleton"
      className={cn("border border-border bg-edge-900", className)}
      {...props}
    />
  )
}

export { Skeleton }
