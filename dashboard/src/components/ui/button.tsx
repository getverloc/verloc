import { Button as ButtonPrimitive } from "@base-ui/react/button"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "cn"

const buttonVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center border border-transparent bg-clip-padding font-mono text-[11.5px] font-medium whitespace-nowrap transition-[background-color,border-color,color,transform] duration-150 ease-out outline-none select-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring/40 active:not-aria-[haspopup]:translate-y-[0.5px] disabled:pointer-events-none disabled:opacity-45 aria-invalid:border-destructive aria-invalid:ring-1 aria-invalid:ring-destructive/30 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5",
  {
    variants: {
      variant: {
        default:
          "border-primary bg-primary text-primary-foreground hover:bg-primary/90",
        outline:
          "border-edge-600 bg-edge-950 text-edge-200 hover:border-edge-400 hover:bg-edge-800 hover:text-foreground aria-expanded:border-edge-400 aria-expanded:bg-edge-800",
        secondary:
          "border-border bg-secondary text-secondary-foreground hover:border-edge-500 hover:bg-edge-800 aria-expanded:bg-secondary",
        ghost:
          "text-edge-300 hover:bg-edge-800 hover:text-foreground aria-expanded:bg-edge-800 aria-expanded:text-foreground",
        destructive:
          "border-destructive/40 bg-destructive/12 text-destructive hover:border-destructive/65 hover:bg-destructive/20 focus-visible:border-destructive/50",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        default:
          "h-8.5 gap-2 px-3.5 has-data-[icon=inline-end]:pr-2.5 has-data-[icon=inline-start]:pl-2.5",
        xs: "h-6.5 gap-1 px-2 text-[10.5px] [&_svg:not([class*='size-'])]:size-3",
        sm: "h-7.5 gap-1.5 px-2.5 text-[11px] [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-10 gap-2 px-4 text-[12.5px]",
        icon: "size-8.5",
        "icon-xs": "size-6.5 [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-7.5 [&_svg:not([class*='size-'])]:size-3.5",
        "icon-lg": "size-10",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

function Button({
  className,
  variant = "default",
  size = "default",
  ...props
}: ButtonPrimitive.Props & VariantProps<typeof buttonVariants>) {
  return (
    <ButtonPrimitive
      data-slot="button"
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button }
