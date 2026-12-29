import { Module } from '@nestjs/common';
import type { ConnectionOptions } from 'bullmq';
import { APP_FILTER, APP_GUARD, DiscoveryModule } from '@nestjs/core';
import { BullModule } from '@nestjs/bullmq';
import { getConfig } from './common/config.js';
import { GlobalExceptionFilter } from './common/errors.js';
import { AnsweringQueue, redisConnectionFromUrl } from './common/redis-connection.js';
import { AdminController } from './modules/admin/admin.controller.js';
import { ExportsProcessor } from './modules/admin/exports.processor.js';
import { MaintenanceProcessor } from './modules/admin/maintenance.processor.js';
import { ExportsService } from './modules/admin/exports.service.js';
import { RecoveryService } from './modules/admin/recovery.service.js';
import { RequeueService } from './modules/admin/requeue.service.js';
import { PartnersController } from './modules/admin/partners.controller.js';
import { PeopleController } from './modules/admin/people.controller.js';
import { PeopleService } from './modules/admin/people.service.js';
import { AlertsService } from './modules/notifications/alerts.service.js';
import { SettingsController } from './modules/admin/settings.controller.js';
import { AuditService } from './modules/audit/audit.service.js';
import { AuthController } from './modules/auth/auth.controller.js';
import { RequestVisibilityGuard } from './modules/auth/request-visibility.js';
import { SessionAuthGuard } from './modules/auth/auth.guard.js';
import { ProviderSignInService } from './modules/auth/provider-sign-in.service.js';
import { AuthService } from './modules/auth/auth.service.js';
import { MembershipsController } from './modules/auth/memberships.controller.js';
import { BillingController } from './modules/billing/billing.controller.js';
import { PlanNoticesService } from './modules/billing/plan-notices.service.js';
import { PlanService } from './modules/billing/plan.service.js';
import { CatalogController } from './modules/catalog/catalog.controller.js';
import { CatalogService } from './modules/catalog/catalog.service.js';
import { EmbeddingService } from './modules/catalog/embedding.service.js';
import { MeaningService } from './modules/catalog/meaning.service.js';
import { AssistantController } from './modules/assistant/assistant.controller.js';
import { AssistantService } from './modules/assistant/assistant.service.js';
import { AssistantChanges } from './modules/assistant/changes.js';
import { AssistantDocuments } from './modules/assistant/documents.service.js';
import { AssistantTools } from './modules/assistant/tools.js';
import { CustomersController } from './modules/customers/customers.controller.js';
import { CustomersProcessor } from './modules/customers/customers.processor.js';
import { KnowledgeController } from './modules/knowledge/knowledge.controller.js';
import { KnowledgeService } from './modules/knowledge/knowledge.service.js';
import { LearningController } from './modules/learning/learning.controller.js';
import { LearningService } from './modules/learning/learning.service.js';
import { ListsController } from './modules/lists/lists.controller.js';
import { ListsService } from './modules/lists/lists.service.js';
import { CustomersService } from './modules/customers/customers.service.js';
import { ErpController } from './modules/erp/erp.controller.js';
import { ErpSyncProcessor } from './modules/erp/erp-sync.processor.js';
import { ErpCheckService } from './modules/erp/erp-check.service.js';
import { ErpDocumentsService } from './modules/erp/erp-documents.service.js';
import { ErpService } from './modules/erp/erp.service.js';
import { MoneyController } from './modules/money/money.controller.js';
import { MoneyService } from './modules/money/money.service.js';
import { EventsGateway } from './modules/events/events.gateway.js';
import { FollowupsController } from './modules/followups/followups.controller.js';
import { FollowupsProcessor } from './modules/followups/followups.processor.js';
import { FollowupsService } from './modules/followups/followups.service.js';
import { HealthController } from './modules/health/health.controller.js';
import { HealthService } from './modules/health/health.service.js';
import { StopWorkers } from './modules/health/stop-workers.service.js';
import { OperatorAlarms } from './modules/operator/alarms.service.js';
import { ChannelsController } from './modules/intake/channels.controller.js';
import { IntakeController } from './modules/intake/intake.controller.js';
import { IntakeProcessor } from './modules/intake/intake.processor.js';
import { IntakeService } from './modules/intake/intake.service.js';
import { LlmService } from './modules/llm/llm.service.js';
import { AliasesController, CustomerMemoryController } from './modules/matching/matching.controller.js';
import { MatchingProcessor } from './modules/matching/matching.processor.js';
import { CustomerMemoryService } from './modules/matching/customer-memory.service.js';
import { MatchingService } from './modules/matching/matching.service.js';
import { OrdersController } from './modules/orders/orders.controller.js';
import { OrdersProcessor } from './modules/orders/orders.processor.js';
import { OrdersService } from './modules/orders/orders.service.js';
import { OperatorAuthService } from './modules/operator/operator-auth.service.js';
import { OperatorController, OperatorLoginController } from './modules/operator/operator.controller.js';
import { OperatorService } from './modules/operator/operator.service.js';
import { PlatformService } from './modules/platform/platform.service.js';
import { PriceRulesController } from './modules/pricing/price-rules.controller.js';
import { QuotePricingService } from './modules/pricing/quote-pricing.service.js';
import { WorkspaceController } from './modules/workspace/workspace.controller.js';
import { MailController } from './modules/mail/mail.controller.js';
import { MailService } from './modules/mail/mail.service.js';
import { SystemMailService } from './modules/mail/system-mail.service.js';
import { EmailBlocks } from './modules/mail/email-blocks.service.js';
import { SesEventsController } from './modules/mail/ses-events.controller.js';
import { OperatorUpdatesController } from './modules/operator/operator-updates.controller.js';
import { UpdatesController } from './modules/updates/updates.controller.js';
import { UpdatesSender } from './modules/updates/updates-sender.service.js';
import { UpdatesService } from './modules/updates/updates.service.js';
import { NotificationsController } from './modules/notifications/notifications.controller.js';
import { BuyerLinksController } from './modules/quotations/buyer-links.controller.js';
import { QuotationsController } from './modules/quotations/quotations.controller.js';
import {
  NotifyProcessor,
  PriceProcessor,
  RulesProcessor,
} from './modules/quotations/quotations.processor.js';
import { QuotationsService } from './modules/quotations/quotations.service.js';
import { RfqsController } from './modules/quotations/rfqs.controller.js';
import { RedisService } from './modules/redis/redis.service.js';
import { ResultsService } from './modules/reports/results.service.js';
import { WeeklyService } from './modules/reports/weekly.service.js';
import { SetupReminders } from './modules/admin/setup-reminders.service.js';
import { ExampleService } from './modules/workspace/example.service.js';
import { ReplayService } from './modules/reports/replay.service.js';
import { ReportsController } from './modules/reports/reports.controller.js';
import { SourcingController } from './modules/sourcing/sourcing.controller.js';
import { SourcingService } from './modules/sourcing/sourcing.service.js';
import { PilotRequestsController } from './modules/site/pilot-requests.controller.js';
import { StorageService } from './modules/storage/storage.service.js';
import { TenancyService } from './modules/tenancy/tenancy.service.js';
import { QUEUES } from './modules/understanding/pipeline.constants.js';
import { PipelineFailureService } from './modules/understanding/pipeline-failure.service.js';
import { SidecarClient } from './modules/understanding/sidecar.client.js';
import { UnderstandingProcessor } from './modules/understanding/understanding.processor.js';
import { UnderstandingService } from './modules/understanding/understanding.service.js';

const workerProviders =
  process.env.MODE === 'api'
    ? []
    : [
        IntakeProcessor,
        UnderstandingProcessor,
        CustomersProcessor,
        MatchingProcessor,
        PriceProcessor,
        RulesProcessor,
        NotifyProcessor,
        OrdersProcessor,
        FollowupsProcessor,
        ErpSyncProcessor,
        ExportsProcessor,
        MaintenanceProcessor,
        PipelineFailureService,
      ];

BullModule.queueClass = AnsweringQueue;

@Module({
  imports: [
    DiscoveryModule,
    BullModule.forRootAsync({
      useFactory: () => {
        return { connection: redisConnectionFromUrl(getConfig().REDIS_URL) as ConnectionOptions };
      },
    }),
    BullModule.registerQueue(
      { name: QUEUES.INTAKE },
      { name: QUEUES.UNDERSTAND },
      { name: QUEUES.CUSTOMERS },
      { name: QUEUES.MATCH },
      { name: QUEUES.PRICE },
      { name: QUEUES.RULES },
      { name: QUEUES.NOTIFY },
      { name: QUEUES.ORDERS },
      { name: QUEUES.FOLLOWUPS },
      { name: QUEUES.ERP_SYNC },
      { name: QUEUES.EXPORT },
      { name: QUEUES.MAINTENANCE },
    ),
  ],
  controllers: [
    AuthController,
    MembershipsController,
    HealthController,
    PilotRequestsController,
    UpdatesController,
    SesEventsController,
    IntakeController,
    ChannelsController,
    CatalogController,
    CustomersController,
    ListsController,
    KnowledgeController,
    LearningController,
    AliasesController,
    CustomerMemoryController,
    PriceRulesController,
    QuotationsController,
    BuyerLinksController,
    NotificationsController,
    MailController,
    WorkspaceController,
    RfqsController,
    ErpController,
    OrdersController,
    FollowupsController,
    SourcingController,
    ReportsController,
    BillingController,
    AssistantController,
    MoneyController,
    PartnersController,
    SettingsController,
    PeopleController,
    AdminController,
    OperatorLoginController,
    OperatorUpdatesController,
    OperatorController,
  ],
  providers: [
    PlatformService,
    TenancyService,
    RedisService,
    StorageService,
    AuditService,
    AuthService,
    ProviderSignInService,
    LlmService,
    SidecarClient,
    IntakeService,
    UnderstandingService,
    CustomersService,
    ListsService,
    KnowledgeService,
    LearningService,
    EmbeddingService,
    MeaningService,
    CatalogService,
    MatchingService,
    CustomerMemoryService,
    ErpService,
    ErpDocumentsService,
    ErpCheckService,
    MoneyService,
    QuotePricingService,
    EventsGateway,
    FollowupsService,
    QuotationsService,
    MailService,
    ReplayService,
    ResultsService,
    WeeklyService,
    SetupReminders,
    ExampleService,
    AlertsService,
    PeopleService,
    OrdersService,
    SourcingService,
    AssistantService,
    AssistantChanges,
    AssistantDocuments,
    AssistantTools,
    RecoveryService,
    RequeueService,
    PlanService,
    PlanNoticesService,
    OperatorAuthService,
    OperatorService,
    EmailBlocks,
    SystemMailService,
    UpdatesService,
    UpdatesSender,
    HealthService,
    StopWorkers,
    OperatorAlarms,
    ExportsService,
    ...workerProviders,
    { provide: APP_FILTER, useClass: GlobalExceptionFilter },
    { provide: APP_GUARD, useClass: SessionAuthGuard },
    { provide: APP_GUARD, useClass: RequestVisibilityGuard },
  ],
  exports: [
    PlatformService,
    TenancyService,
    RedisService,
    StorageService,
    AuditService,
    AuthService,
    CatalogService,
    MatchingService,
    QuotationsService,
    IntakeService,
    UnderstandingService,
    ErpService,
    OrdersService,
    FollowupsService,
    SourcingService,
    AssistantService,
    AssistantChanges,
    AssistantDocuments,
    AssistantTools,
  ],
})
export class AppModule {}
