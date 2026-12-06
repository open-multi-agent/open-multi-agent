import * as React from 'react'
import { cn } from '@/lib/utils'

function Input({ className, type, ...props }: React.ComponentProps<'input'>) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        'border-input placeholder:text-muted-foreground flex h-8 w-full min-w-0 rounded-md border bg-background px-2.5 py-1 text-[13px]',
        className,
      )}
      {...props}
    />
  )
}

export { Input }
