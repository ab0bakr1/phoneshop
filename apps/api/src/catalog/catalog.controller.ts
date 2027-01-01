import { Body, Controller, Get, Headers, HttpCode, Inject, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { PRODUCT_TYPES, SERVICE_TYPES, VARIANT_CONDITIONS } from '@phoneshop/shared';
import { z } from 'zod';
import { Actor, CurrentActor, RequirePermissions } from '../auth/guard';
import { parse } from '../common/validate';
import { ProductsService } from './products.service';
import { ShopServicesService } from './shop-services.service';

const uuid = new ParseUUIDPipe();
const id = z.string().uuid().toLowerCase();
const name = z.string().trim().min(1).max(100);
const attr = z.string().trim().max(40).nullish();
const description = z.string().trim().max(500).nullish();
const price = { price: z.string().max(32), currencyCode: z.enum(['YER', 'USD']) };
// strict: a field that cannot change (productType, sku, a price in PATCH) is an error, not silently ignored.
const Named = z.object({ name }).strict();
const Category = z.object({ name, parentId: id.nullish() }).strict();
const Product = z.object({ name, productType: z.enum(PRODUCT_TYPES), categoryId: id, brandId: id.nullish() }).strict();
const ProductPatch = Product.omit({ productType: true }).partial().extend({ isActive: z.boolean().optional() }).strict();
const Variant = z.object({ sku: z.string().max(64), condition: z.enum(VARIANT_CONDITIONS).optional(),
  color: attr, storage: attr, ...price }).strict();
const VariantPatch = z.object({ color: attr, storage: attr, isActive: z.boolean().optional() }).strict();
const Service = z.object({ code: z.string().max(64), nameAr: name, nameEn: name, description,
  serviceType: z.enum(SERVICE_TYPES), ...price }).strict();
const ServicePatch = z.object({ nameAr: name.optional(), nameEn: name.optional(), description, isActive: z.boolean().optional() }).strict();
const Price = z.object(price).strict();
const pageOf = (page?: string) => parse(z.coerce.number().int().min(1).default(1), page);

/** SRS 3.4: every staff role reads the catalog; only products.manage changes it or reads price history. */
@Controller()
export class CatalogController {
  constructor(@Inject(ProductsService) private readonly products: ProductsService,
              @Inject(ShopServicesService) private readonly services: ShopServicesService) {}

  @RequirePermissions('products.view') @Get('categories')
  categories() { return this.products.categories(); }

  @RequirePermissions('products.manage') @Post('categories')
  addCategory(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    return this.products.createCategory(a.userId, key, parse(Category, body));
  }

  @RequirePermissions('products.manage') @Patch('categories/:id') @HttpCode(204)
  async renameCategory(@CurrentActor() a: Actor, @Param('id', uuid) target: string, @Body() body: unknown) {
    await this.products.rename(a.userId, 'category', target, parse(Named, body).name);
  }

  @RequirePermissions('products.view') @Get('brands')
  brands() { return this.products.brands(); }

  @RequirePermissions('products.manage') @Post('brands')
  addBrand(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    return this.products.createBrand(a.userId, key, parse(Named, body));
  }

  @RequirePermissions('products.manage') @Patch('brands/:id') @HttpCode(204)
  async renameBrand(@CurrentActor() a: Actor, @Param('id', uuid) target: string, @Body() body: unknown) {
    await this.products.rename(a.userId, 'brand', target, parse(Named, body).name);
  }

  @RequirePermissions('products.view') @Get('products')
  list(@Query('q') q?: string, @Query('page') page?: string) {
    return this.products.list(parse(z.string().trim().max(100).default(''), q), pageOf(page));
  }

  @RequirePermissions('products.view') @Get('products/:id')
  get(@Param('id', uuid) target: string) { return this.products.get(target); }

  @RequirePermissions('products.manage') @Post('products')
  add(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    return this.products.create(a.userId, key, parse(Product, body));
  }

  @RequirePermissions('products.manage') @Patch('products/:id') @HttpCode(204)
  async update(@CurrentActor() a: Actor, @Param('id', uuid) target: string, @Body() body: unknown) {
    await this.products.update(a.userId, target, parse(ProductPatch, body));
  }

  @RequirePermissions('products.manage') @Post('products/:id/variants')
  addVariant(@CurrentActor() a: Actor, @Param('id', uuid) target: string, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    return this.products.addVariant(a.userId, key, target.toLowerCase(), parse(Variant, body));
  }

  @RequirePermissions('products.manage') @Patch('variants/:id') @HttpCode(204)
  async updateVariant(@CurrentActor() a: Actor, @Param('id', uuid) target: string, @Body() body: unknown) {
    await this.products.updateVariant(a.userId, target, parse(VariantPatch, body));
  }

  @RequirePermissions('products.manage') @Put('variants/:id/price')
  variantPrice(@CurrentActor() a: Actor, @Param('id', uuid) target: string, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    return this.products.setPrice(a.userId, key, target.toLowerCase(), parse(Price, body));
  }

  @RequirePermissions('products.manage') @Get('variants/:id/price-history')
  variantHistory(@Param('id', uuid) target: string, @Query('page') page?: string) {
    return this.products.priceHistory(target, pageOf(page));
  }

  @RequirePermissions('products.view') @Get('services')
  listServices() { return this.services.list(); }

  @RequirePermissions('products.manage') @Post('services')
  addService(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    return this.services.create(a.userId, key, parse(Service, body));
  }

  @RequirePermissions('products.manage') @Patch('services/:id') @HttpCode(204)
  async updateService(@CurrentActor() a: Actor, @Param('id', uuid) target: string, @Body() body: unknown) {
    await this.services.update(a.userId, target, parse(ServicePatch, body));
  }

  @RequirePermissions('products.manage') @Put('services/:id/price')
  servicePrice(@CurrentActor() a: Actor, @Param('id', uuid) target: string, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    return this.services.setPrice(a.userId, key, target.toLowerCase(), parse(Price, body));
  }

  @RequirePermissions('products.manage') @Get('services/:id/price-history')
  serviceHistory(@Param('id', uuid) target: string, @Query('page') page?: string) {
    return this.services.priceHistory(target, pageOf(page));
  }
}
