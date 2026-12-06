import { Check, ChevronDown } from 'lucide-react'
import { AGENT_IDS, AGENT_NAMES, type AgentId } from '@/api/agents'
import { useAgents } from '@/agents/AgentsProvider'
import { shownStatus } from '@/agents/state'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { useI18n } from '@/i18n/I18nProvider'
import { cn } from '@/lib/utils'

/** Borderless agent picker. Agents that cannot run now are listed but disabled, with the reason. */
export function AgentSelect({
  value,
  onChange,
  className,
  align = 'end',
  label,
}: {
  value: AgentId | null
  onChange: (id: AgentId) => void
  className?: string
  align?: 'start' | 'end'
  label?: string
}) {
  const { t } = useI18n()
  const { rows, usable } = useAgents()
  const current = value === null ? t('agent.none') : AGENT_NAMES[value]
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={label ?? t('agent.pick', { name: current })}
          className={cn(
            'group inline-flex h-6 items-center gap-0.5 rounded-md px-1.5 text-xs whitespace-nowrap text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent',
            className,
          )}
        >
          {current}
          <ChevronDown className="size-3 opacity-0 transition-opacity group-hover:opacity-100 group-data-[state=open]:opacity-100" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} className="w-52">
        {AGENT_IDS.map((id) => {
          const ok = usable.includes(id)
          const state = shownStatus(rows[id])?.state ?? (rows[id].phase === 'failed' ? 'failed' : 'checking')
          return (
            <DropdownMenuItem key={id} disabled={!ok} onSelect={() => onChange(id)} className="data-[disabled]:opacity-50">
              <span className="w-4">{id === value && <Check className="size-3.5" />}</span>
              {AGENT_NAMES[id]}
              {!ok && (
                <span className="ml-auto text-xs text-subtle">
                  {state === 'signedOut'
                    ? t('agent.signedOut')
                    : state === 'notInstalled'
                      ? t('agent.notInstalled')
                      : state === 'failed'
                        ? t('agent.checkFailed')
                        : t('agent.checking')}
                </span>
              )}
            </DropdownMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
