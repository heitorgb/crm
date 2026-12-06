import { Module } from '@nestjs/common';
import { ConversationsModule } from '../conversations/conversations.module.js';
import { ModulesModule } from '../modules/modules.module.js';
import { WhatsAppModule } from '../whatsapp/whatsapp.module.js';
import { StoreOrdersController } from './store-orders.controller.js';
import { StoreOrdersService } from './store-orders.service.js';
import { StoreOrderCustomerNoticeDispatcherService } from './store-order-customer-notice-dispatcher.service.js';
import { StoreOrderDeliverySchedulerService } from './store-order-delivery-scheduler.service.js';
import { StoreOrderWhatsAppReminderService } from './store-order-whatsapp-reminder.service.js';
import { StoreOrderSyncService } from './store-order-sync.service.js';

@Module({
  imports: [ModulesModule, ConversationsModule, WhatsAppModule],
  controllers: [StoreOrdersController],
  providers: [
    StoreOrdersService,
    StoreOrderCustomerNoticeDispatcherService,
    StoreOrderDeliverySchedulerService,
    StoreOrderWhatsAppReminderService,
    StoreOrderSyncService,
  ],
})
export class StoreOrdersModule {}
