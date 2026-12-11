import type { AdminModel } from '../../api';
import { Badge } from '../ui/badge';
import { Field, FieldLabel } from '../ui/field';
import { Textarea } from '../ui/textarea';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip';

export type ModelCapabilitiesDraft = Pick<AdminModel, 'attachment' | 'reasoning' | 'temperature' | 'modalities'> & {
  input_modalities_text?: string;
  output_modalities_text?: string;
};

type ModelCapabilitiesProps = {
  model: ModelCapabilitiesDraft;
  onChange: (patch: Partial<ModelCapabilitiesDraft>) => void;
  idPrefix?: string;
};

const COMMON_MODALITIES = ['text', 'image', 'audio', 'video', 'pdf'] as const;

export function ModelCapabilities({ model, onChange, idPrefix = 'em' }: ModelCapabilitiesProps) {
  const capHelpId = `${idPrefix}-capabilities-help`;
  const modHelpId = `${idPrefix}-modalities-help`;

  const parseModalities = (direction: 'input' | 'output'): string[] => {
    const textKey = direction === 'input' ? 'input_modalities_text' : 'output_modalities_text';
    const raw = model[textKey] ?? model.modalities?.[direction]?.join('\n') ?? '';
    return raw.split('\n').map((s) => s.trim()).filter(Boolean);
  };

  const toggleModality = (direction: 'input' | 'output', modality: string) => {
    const textKey = direction === 'input' ? 'input_modalities_text' : 'output_modalities_text';
    const current = parseModalities(direction);
    const exists = current.some((item) => item.toLowerCase() === modality);
    const next = exists
      ? current.filter((item) => item.toLowerCase() !== modality)
      : [...current, modality];
    onChange({ [textKey]: next.join('\n') });
  };

  return (
    <div className="min-w-0 space-y-4 border border-border bg-edge-950 p-3 sm:p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[11px] font-medium uppercase tracking-[0.12em] text-foreground">Capabilities & Modalities</p>
        <span className="text-[10px] text-muted-foreground">Untouched fields inherit catalog metadata</span>
      </div>
      <p id={capHelpId} className="text-[11px] leading-relaxed text-muted-foreground">
        Leave unset fields untouched to preserve inherited or unknown metadata. Choosing Yes or No saves an explicit override; saved overrides cannot be reset to unknown here.
      </p>

      <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-3">
        {([
          ['attachment', 'Attachments'],
          ['reasoning', 'Reasoning'],
          ['temperature', 'Temperature'],
        ] as const).map(([field, label]) => {
          const val = model[field];
          const isExplicit = val !== undefined;
          return (
            <div key={field} className="min-w-0 space-y-1.5" role="group" aria-labelledby={`${idPrefix}-${field}-label`} aria-describedby={capHelpId}>
              <div className="flex flex-wrap items-center justify-between gap-1">
                <span id={`${idPrefix}-${field}-label`} className="text-[11px] font-medium text-foreground/90">{label}</span>
                <span className={`text-[10px] ${isExplicit ? 'text-primary' : 'text-muted-foreground'}`}>
                  {val === undefined ? 'Inherited' : val ? 'Explicit · Yes' : 'Explicit · No'}
                </span>
              </div>
              <div className="grid min-w-0 grid-cols-3 border border-border bg-background/70 p-0.5 text-[10.5px] sm:text-[11px]">
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        disabled={isExplicit}
                        aria-pressed={!isExplicit}
                        className={`min-w-0 truncate px-1 py-1 text-center font-medium transition-colors sm:px-1.5 ${
                          !isExplicit
                            ? 'bg-edge-800 text-foreground'
                            : 'cursor-not-allowed text-muted-foreground/40'
                        }`}
                      >
                        Inherit
                      </button>
                    }
                  />
                  <TooltipContent>
                    {isExplicit
                      ? 'Explicitly set values cannot be reset to unknown here.'
                      : 'Untouched — inherits catalog or unknown metadata.'}
                  </TooltipContent>
                </Tooltip>
                <button
                  type="button"
                  aria-pressed={val === true}
                  onClick={() => onChange({ [field]: true })}
                  className={`min-w-0 truncate px-1 py-1 text-center font-medium transition-colors sm:px-1.5 ${
                    val === true
                      ? 'bg-primary/15 text-primary ring-1 ring-primary/35'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  Yes
                </button>
                <button
                  type="button"
                  aria-pressed={val === false}
                  onClick={() => onChange({ [field]: false })}
                  className={`min-w-0 truncate px-1 py-1 text-center font-medium transition-colors sm:px-1.5 ${
                    val === false
                      ? 'bg-destructive/15 text-destructive ring-1 ring-destructive/35'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  No
                </button>
              </div>
            </div>
          );
        })}
      </div>

      <div className="space-y-3 border-t border-border pt-3">
        <p id={modHelpId} className="text-[11px] leading-relaxed text-muted-foreground">
          Toggle common modalities or edit one per line. Untouched blank fields stay unknown; clearing an edited list saves an empty list.
        </p>
        <div className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2">
          {(['input', 'output'] as const).map((direction) => {
            const textKey = direction === 'input' ? 'input_modalities_text' : 'output_modalities_text';
            const isTouched = model[textKey] !== undefined || model.modalities?.[direction] !== undefined;
            const activeList = parseModalities(direction);
            const activeSet = new Set(activeList.map((s) => s.toLowerCase()));
            return (
              <Field key={direction} className="min-w-0 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <FieldLabel htmlFor={`${idPrefix}-modalities-${direction}`}>
                    {direction === 'input' ? 'Input modalities' : 'Output modalities'}
                  </FieldLabel>
                  <Badge variant="outline" className="h-4 border-border px-1.5 text-[10px] font-normal normal-case text-muted-foreground">
                    {!isTouched ? 'Inherited' : activeList.length === 0 ? 'Empty list' : `${activeList.length} set`}
                  </Badge>
                </div>
                <div className="flex flex-wrap gap-1">
                  {COMMON_MODALITIES.map((mod) => {
                    const active = activeSet.has(mod);
                    return (
                      <button
                        key={mod}
                        type="button"
                        aria-pressed={active}
                        onClick={() => toggleModality(direction, mod)}
                        className={`border px-2 py-0.5 text-[10.5px] font-medium transition-colors ${
                          active
                            ? 'border-primary/40 bg-primary/15 text-primary'
                            : 'border-border bg-edge-950 text-muted-foreground hover:border-border hover:text-foreground'
                        }`}
                      >
                        {mod}
                      </button>
                    );
                  })}
                </div>
                <Textarea
                  id={`${idPrefix}-modalities-${direction}`}
                  value={model[textKey] ?? model.modalities?.[direction]?.join('\n') ?? ''}
                  onChange={(e) => onChange({ [textKey]: e.target.value })}
                  rows={2}
                  aria-describedby={modHelpId}
                  placeholder={isTouched ? 'No modalities (empty list)' : 'Inherited / unknown (one per line)'}
                  className="min-w-0 font-mono text-xs"
                />
              </Field>
            );
          })}
        </div>
      </div>
    </div>
  );
}
