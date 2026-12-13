// What an agent picker says about one of the operator's custom agents: its
// label, and why it cannot be picked when it cannot. Shared by Quick Launch,
// the new-pane agent menu and the fan-out dialog.

import type { t as translate } from '../i18n';
import type { CustomAgentPickerEntry } from '../../shared/customAgents';

type Translate = typeof translate;

/** The name, with the state in words when a pick will not start it at once. */
export function customAgentPickerLabel(t: Translate, entry: Pick<CustomAgentPickerEntry, 'name' | 'state'>): string {
  switch (entry.state) {
    case 'ready': return entry.name;
    case 'ask': return t('customAgentPicker.labelAsk', { name: entry.name });
    default: return t('customAgentPicker.labelUnavailable', { name: entry.name });
  }
}

/** The hover text: what a pick does, or why it cannot be picked. */
export function customAgentPickerReason(t: Translate, entry: Pick<CustomAgentPickerEntry, 'state'>): string {
  switch (entry.state) {
    case 'ready': return t('customAgentPicker.reasonReady');
    case 'ask': return t('customAgentPicker.reasonAsk');
    case 'removed': return t('customAgentPicker.reasonRemoved');
    default: return t('customAgentPicker.reasonUnreadable');
  }
}
