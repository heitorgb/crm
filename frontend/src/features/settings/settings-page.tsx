import {
  Bell,
  Building2,
  Headset,
  Menu,
  Palette,
  Smartphone,
  Sparkles,
  Store,
  Users,
} from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { PageHeader } from '@/components/common/page-header';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useAuthStore } from '@/stores/auth-store';
import { AiSettingsTab } from '@/features/ai/ai-settings-tab';
import { AppearanceTab } from './appearance-tab';
import { AttendanceTab } from './attendance-tab';
import { NotificationsTab } from './notifications-tab';
import { CustomMenuTab } from '@/features/custom-menu/custom-menu-tab';
import { OrganizationTab } from './organization-tab';
import { TeamTab } from './team-tab';
import { WhatsAppTab } from './whatsapp-tab';
import { StoresSettingsTab } from '@/features/store-orders/stores-settings-tab';
import { useEnabledModules } from '@/features/modules/queries';
import { MODULE_KEYS } from '@/types/modules';

const settingsTabs = [
  'organization',
  'team',
  'appearance',
  'attendance',
  'notifications',
  'whatsapp',
  'stores',
  'menu',
  'ai',
] as const;

type SettingsTab = (typeof settingsTabs)[number];

function isSettingsTab(value: string | null): value is SettingsTab {
  return value !== null && (settingsTabs as readonly string[]).includes(value);
}

export function SettingsPage() {
  const role = useAuthStore((state) => state.session?.role);
  const canManage = role === 'OWNER' || role === 'ADMIN';
  const enabledModules = useEnabledModules().data;
  const deliveriesEnabled = enabledModules?.includes(MODULE_KEYS.DELIVERIES) === true;

  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get('tab');
  const activeTab: SettingsTab = isSettingsTab(tabParam)
    && (tabParam !== 'stores' || deliveriesEnabled)
    && (canManage || (tabParam !== 'team' && tabParam !== 'whatsapp' && tabParam !== 'ai')) ? tabParam : 'organization';

  const handleTabChange = (value: string): void => {
    if (!isSettingsTab(value)) return;
    setSearchParams(value === 'organization' ? {} : { tab: value }, { replace: true });
  };

  return (
    <div className="space-y-5">
      <PageHeader
        title="Configurações"
        description={canManage ? 'Organização, equipe, lojas, aparência, WhatsApp, menu personalizado e IA.' : 'Preferências e configurações da organização.'}
      />

      <Tabs value={activeTab} onValueChange={handleTabChange}>
        <TabsList className="hidden h-auto flex-wrap lg:inline-flex">
          <TabsTrigger value="organization">
            <Building2 />
            Organização
          </TabsTrigger>
          {canManage && <TabsTrigger value="team">
            <Users />
            Equipe
          </TabsTrigger>}
          <TabsTrigger value="appearance">
            <Palette />
            Aparência
          </TabsTrigger>
          <TabsTrigger value="attendance">
            <Headset />
            Atendimento
          </TabsTrigger>
          <TabsTrigger value="notifications">
            <Bell />
            Notificações
          </TabsTrigger>
          {canManage && <TabsTrigger value="whatsapp">
            <Smartphone />
            WhatsApp
          </TabsTrigger>}
          {deliveriesEnabled && <TabsTrigger value="stores">
            <Store />
            Lojas
          </TabsTrigger>}
          <TabsTrigger value="menu">
            <Menu />
            Menu Personalizado
          </TabsTrigger>
          {canManage && <TabsTrigger value="ai">
            <Sparkles />
            IA
          </TabsTrigger>}
        </TabsList>

        <TabsContent value="organization">
          <OrganizationTab canManage={canManage} />
        </TabsContent>
        {canManage && <TabsContent value="team">
          <TeamTab canManage={canManage} />
        </TabsContent>}
        <TabsContent value="appearance">
          <AppearanceTab />
        </TabsContent>
        <TabsContent value="attendance">
          <AttendanceTab />
        </TabsContent>
        <TabsContent value="notifications">
          <NotificationsTab />
        </TabsContent>
        {canManage && <TabsContent value="whatsapp">
          <WhatsAppTab />
        </TabsContent>}
        {deliveriesEnabled && <TabsContent value="stores">
          <StoresSettingsTab canManage={canManage} />
        </TabsContent>}
        <TabsContent value="menu">
          <CustomMenuTab canManage={canManage} />
        </TabsContent>
        {canManage && <TabsContent value="ai">
          <AiSettingsTab canManage={canManage} />
        </TabsContent>}
      </Tabs>
    </div>
  );
}
