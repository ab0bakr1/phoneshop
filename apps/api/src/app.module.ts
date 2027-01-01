import { Controller, Get, Global, Inject, MiddlewareConsumer, Module, NestModule, ServiceUnavailableException } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { AuthController } from './auth/auth.controller';
import { AuthService } from './auth/auth.service';
import { AuthGuard, Public } from './auth/guard';
import { RateLimitGuard } from './common/rate-limit';
import { securityHeaders } from './common/security-headers';
import { DomainErrorFilter } from './common/errors';
import { UsersController } from './users/users.controller';
import { UsersService } from './users/users.service';
import { CustomersController } from './customers/customers.controller';
import { CustomersService } from './customers/customers.service';
import { ExchangeRatesController } from './currencies/exchange-rates.controller';
import { ExchangeRatesService } from './currencies/exchange-rates.service';
import { SettingsController } from './settings/settings.controller';
import { SettingsService } from './settings/settings.service';
import { CatalogController } from './catalog/catalog.controller';
import { ProductsService } from './catalog/products.service';
import { ShopServicesService } from './catalog/shop-services.service';
import { StockController } from './stock/stock.controller';
import { StockService } from './stock/stock.service';
import { PurchasingController } from './purchasing/purchasing.controller';
import { PurchasesService } from './purchasing/purchases.service';
import { SuppliersService } from './purchasing/suppliers.service';
import { BillingController } from './billing/billing.controller';
import { InvoicesService } from './billing/invoices.service';
import { PaymentsService } from './billing/payments.service';
import { FinanceController } from './finance/finance.controller';
import { DisbursementsService } from './finance/disbursements.service';
import { ExpensesService } from './finance/expenses.service';
import { DeviceCostsService } from './finance/device-costs.service';
import { AttachmentsController } from './files/attachments.controller';
import { AttachmentsService } from './files/attachments.service';
import { createStorage, FILE_STORAGE } from './files/storage';
import { SalesController } from './sales/sales.controller';
import { SalesService } from './sales/sales.service';
import { ReturnsController } from './returns/returns.controller';
import { ReturnsService } from './returns/returns.service';
import { RefundsService } from './returns/refunds.service';
import { RepairsController } from './repairs/repairs.controller';
import { RepairsService } from './repairs/repairs.service';
import { QuotingService } from './repairs/quoting.service';
import { SoftwareJobsService } from './software/software-jobs.service';
import { SoftwareController } from './software/software.controller';
import { SoftwareService } from './software/software.service';
import { BuybackController } from './buyback/buyback.controller';
import { BuybackService } from './buyback/buyback.service';
import { AccountService } from './shop/account.service';
import { ShopCatalogService } from './shop/catalog.service';
import { OrdersService } from './shop/orders.service';
import { disabledOtpSender, OTP_SENDER } from './shop/otp';
import { RequestsService } from './shop/requests.service';
import { ShopCustomerController, ShopPublicController } from './shop/shop.controller';
import { ShopStaffController } from './shop/staff.controller';
import { NotificationsController } from './notifications/notifications.controller';
import { ReportsController } from './reports/reports.controller';
import { ReportsService } from './reports/reports.service';
import { AuditService } from './common/audit.service';
import { IdempotencyService } from './common/idempotency.service';
import { PrismaService } from './prisma/prisma.service';

@Controller('health')
class HealthController {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  /** Used by the container health check: fails when the database is unreachable. */
  @Public() @Get() async check() {
    try { await this.prisma.$queryRaw`SELECT 1`; } catch { throw new ServiceUnavailableException({ status: 'down' }); }
    return { status: 'ok' };
  }
}

@Global()
@Module({
  providers: [PrismaService, IdempotencyService, AuditService],
  exports: [PrismaService, IdempotencyService, AuditService],
})
class CoreModule {}

@Module({
  imports: [CoreModule],
  controllers: [HealthController, AuthController, UsersController, CustomersController,
    ExchangeRatesController, SettingsController, CatalogController, StockController, PurchasingController, BillingController, FinanceController, AttachmentsController, SalesController, ReturnsController, RepairsController, SoftwareController, BuybackController,
    ShopPublicController, ShopCustomerController, ShopStaffController, ReportsController, NotificationsController],
  providers: [ReportsService, AccountService, ShopCatalogService, OrdersService, RequestsService, { provide: OTP_SENDER, useValue: disabledOtpSender },
    AuthService, UsersService, CustomersService, ExchangeRatesService, SettingsService, ProductsService, ShopServicesService, StockService, SuppliersService, PurchasesService, InvoicesService, PaymentsService,
    DisbursementsService, ExpensesService, DeviceCostsService, AttachmentsService, SalesService, ReturnsService, RefundsService, RepairsService, QuotingService, SoftwareJobsService, SoftwareService, BuybackService, { provide: FILE_STORAGE, useFactory: () => createStorage() },
    { provide: APP_GUARD, useClass: AuthGuard }, { provide: APP_GUARD, useClass: RateLimitGuard }, { provide: APP_FILTER, useClass: DomainErrorFilter }],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) { consumer.apply(securityHeaders).forRoutes('*'); }
}
