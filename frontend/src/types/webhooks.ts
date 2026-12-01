export type WebhookExecutionStatus = 'PROCESSING' | 'SUCCESS' | 'FAILED';

export interface WebhookIntegration {
  id: string;
  name: string;
  whatsappInstanceId: string;
  instanceName: string;
  instanceStatus: 'CONNECTED' | 'CONNECTING' | 'DISCONNECTED' | 'ERROR';
  groupJid: string;
  groupName: string | null;
  groups: WebhookDestination[];
  active: boolean;
  secretHint: string;
  createdAt: string;
  updatedAt: string;
}

export interface WebhookIntegrationWithSecret extends WebhookIntegration {
  secret: string;
}

export interface WebhookIntegrationInput {
  name: string;
  whatsappInstanceId: string;
  groupJids: string[];
  active?: boolean;
}

export interface WebhookDestination {
  groupJid: string;
  groupName: string | null;
}

export type WebhookDelivery = WebhookDestination & (
  | { status: 'SUCCESS'; externalMessageId: string | null }
  | { status: 'FAILED'; errorCode: string; errorMessage: string }
);

export interface WebhookGroup {
  jid: string;
  name: string | null;
  size: number | null;
}

export interface WebhookExecution {
  id: string;
  status: WebhookExecutionStatus;
  externalMessageId: string | null;
  messageId: string | null;
  conversationId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  deliveries?: WebhookDelivery[];
  createdAt: string;
}
