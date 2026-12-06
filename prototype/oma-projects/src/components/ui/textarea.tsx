import * as React from 'react'
import { cn } from '@/lib/utils'

function Textarea({ className, ...props }: React.ComponentProps<'textarea'>) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        'border-input placeholder:text-muted-foreground flex min-h-16 w-full rounded-md border bg-background px-2.5 py-2 text-[13px]',
        className,
      )}
      {...props}
    />
  )
}

export { Textarea }
