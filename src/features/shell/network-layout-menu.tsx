import { LayoutList } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import {
  ContextMenuLabel,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from '@/components/ui/context-menu';
import { t } from '@/i18n';
import { type ListDensity, type NetworkListLayout, useSettings } from '@/store/settings';
import { networkLayoutDefaults } from './room-filters';

const DEFAULT = 'default';

/** Rail context submenu: chat list appearance of one network, each field "default" or an override. */
export function NetworkLayoutMenu({ networkId }: { networkId: string }) {
  const { own, groupRooms, showRoomIcons, density, setNetworkLayout } = useSettings(
    useShallow((s) => ({
      own: s.networkLayouts[networkId],
      groupRooms: s.groupRooms,
      showRoomIcons: s.showRoomIcons,
      density: s.density,
      setNetworkLayout: s.setNetworkLayout,
    })),
  );
  // What "default" resolves to: the network's own default, else the global setting.
  const fallback = { groupRooms, showRoomIcons, density, ...networkLayoutDefaults(networkId) };
  const onOff = (on: boolean) => (on ? t('shell.layoutOn') : t('shell.layoutOff'));
  const densityLabel = (d: ListDensity) => (d === 'compact' ? t('settings.densityCompact') : t('settings.densityComfortable'));
  const bool = (v: boolean | undefined) => (v === undefined ? DEFAULT : v ? 'on' : 'off');
  const set = (patch: NetworkListLayout) => setNetworkLayout(networkId, patch);

  return (
    <ContextMenuSub>
      <ContextMenuSubTrigger>
        <LayoutList />
        {t('shell.listLayout')}
      </ContextMenuSubTrigger>
      <ContextMenuSubContent className="w-60">
        <ContextMenuLabel>{t('shell.layoutGrouping')}</ContextMenuLabel>
        <ContextMenuRadioGroup
          value={bool(own?.groupRooms)}
          onValueChange={(v) => set({ groupRooms: v === DEFAULT ? undefined : v === 'on' })}
        >
          <ContextMenuRadioItem value={DEFAULT}>
            {t('shell.layoutDefault', { value: onOff(fallback.groupRooms) })}
          </ContextMenuRadioItem>
          <ContextMenuRadioItem value="on">{t('shell.layoutOn')}</ContextMenuRadioItem>
          <ContextMenuRadioItem value="off">{t('shell.layoutOff')}</ContextMenuRadioItem>
        </ContextMenuRadioGroup>
        <ContextMenuSeparator />
        <ContextMenuLabel>{t('shell.layoutIcons')}</ContextMenuLabel>
        <ContextMenuRadioGroup
          value={bool(own?.showRoomIcons)}
          onValueChange={(v) => set({ showRoomIcons: v === DEFAULT ? undefined : v === 'on' })}
        >
          <ContextMenuRadioItem value={DEFAULT}>
            {t('shell.layoutDefault', { value: onOff(fallback.showRoomIcons) })}
          </ContextMenuRadioItem>
          <ContextMenuRadioItem value="on">{t('shell.layoutOn')}</ContextMenuRadioItem>
          <ContextMenuRadioItem value="off">{t('shell.layoutOff')}</ContextMenuRadioItem>
        </ContextMenuRadioGroup>
        <ContextMenuSeparator />
        <ContextMenuLabel>{t('shell.layoutDensity')}</ContextMenuLabel>
        <ContextMenuRadioGroup
          value={own?.density ?? DEFAULT}
          onValueChange={(v) => set({ density: v === DEFAULT ? undefined : (v as ListDensity) })}
        >
          <ContextMenuRadioItem value={DEFAULT}>
            {t('shell.layoutDefault', { value: densityLabel(fallback.density) })}
          </ContextMenuRadioItem>
          <ContextMenuRadioItem value="comfortable">{t('settings.densityComfortable')}</ContextMenuRadioItem>
          <ContextMenuRadioItem value="compact">{t('settings.densityCompact')}</ContextMenuRadioItem>
        </ContextMenuRadioGroup>
      </ContextMenuSubContent>
    </ContextMenuSub>
  );
}
