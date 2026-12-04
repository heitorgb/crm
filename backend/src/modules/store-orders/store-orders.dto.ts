import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsEnum, IsIn, IsISO8601, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength, ValidateIf, ValidateNested } from 'class-validator';
import { DeliveryConfirmationMode, StoreOrderStatus } from '@prisma/client';
import { IsBoolean } from 'class-validator';
import { Type } from 'class-transformer';

const DECIMAL_PATTERN = /^\d{1,10}(?:\.\d{1,4})?$/;
const PRODUCT_ID_PATTERN = /^[1-9]\d{0,9}$/;

export class ApprovedOrderItemDto {
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  productCode!: string;

  @IsOptional()
  @Matches(PRODUCT_ID_PATTERN)
  colorCode?: string | null;

  @IsString()
  @MinLength(1)
  @MaxLength(500)
  description!: string;

  @IsString()
  @Matches(DECIMAL_PATTERN)
  quantity!: string;

  @IsString()
  @Matches(DECIMAL_PATTERN)
  unitPrice!: string;

  @IsString()
  @Matches(DECIMAL_PATTERN)
  lineTotal!: string;
}

export class CreateStoreDto {
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(120)
  externalCode!: string;

  @IsEnum(DeliveryConfirmationMode)
  @IsOptional()
  deliveryConfirmationMode?: DeliveryConfirmationMode;

  @IsOptional()
  @IsUUID()
  whatsappInstanceId?: string | null;
}

export class UpdateStoreDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsEnum(DeliveryConfirmationMode)
  deliveryConfirmationMode?: DeliveryConfirmationMode;

  @IsOptional()
  @IsBoolean()
  active?: boolean;

  @IsOptional()
  @IsUUID()
  whatsappInstanceId?: string | null;

  @IsOptional()
  @IsInt()
  @Min(5)
  @Max(1440)
  separationReminderMinutes?: number | null;

  @ValidateIf((_dto: UpdateStoreDto, value: unknown) => value !== undefined)
  @IsBoolean()
  separationReminderWhatsAppEnabled?: boolean;

  @ValidateIf((_dto: UpdateStoreDto, value: unknown) => value !== undefined)
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @MaxLength(32, { each: true })
  separationReminderWhatsAppRecipients?: string[];
}

export class ApprovedOrderDto {
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  externalOrderId!: string;

  @IsISO8601({ strict: true })
  approvedAt!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  customerName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(10000)
  orderText?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => ApprovedOrderItemDto)
  items?: ApprovedOrderItemDto[];

  @IsOptional()
  @IsString()
  @Matches(DECIMAL_PATTERN)
  totalAmount?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(2_147_483_647)
  revision?: number;

  @IsOptional()
  @IsBoolean()
  cancelled?: boolean;
}

export class StoreOrderSnapshotDto {
  @IsInt()
  @Min(0)
  @Max(2_147_483_647)
  revision!: number;

  @IsBoolean()
  cancelled!: boolean;

  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => ApprovedOrderItemDto)
  items!: ApprovedOrderItemDto[];

  @Matches(DECIMAL_PATTERN)
  totalAmount!: string;
}

class StoreOrderQuantityDto {
  @Matches(PRODUCT_ID_PATTERN)
  productCode!: string;

  @ValidateIf((_, value) => value !== null)
  @Matches(PRODUCT_ID_PATTERN)
  colorCode!: string | null;

  @IsInt()
  @Min(0)
  @Max(2_147_483_647)
  quantity!: number;
}

export class EditOrderQuantitiesDto {
  @IsInt()
  @Min(0)
  @Max(2_147_483_647)
  revision!: number;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ArrayUnique((item: StoreOrderQuantityDto) => JSON.stringify([item?.productCode, item?.colorCode]))
  @ValidateNested({ each: true })
  @Type(() => StoreOrderQuantityDto)
  items!: StoreOrderQuantityDto[];
}

export const STORE_ORDER_SYNC_ERRORS = [
  'ORDER_NOT_FOUND', 'ORDER_NOT_EDITABLE', 'ITEM_NOT_FOUND', 'AMBIGUOUS_ITEMS',
  'INVALID_ITEMS', 'INSUFFICIENT_STOCK', 'REVISION_CONFLICT',
] as const;

export class CompleteOrderCommandDto {
  @IsOptional()
  @IsIn(STORE_ORDER_SYNC_ERRORS)
  error?: typeof STORE_ORDER_SYNC_ERRORS[number];

  @IsOptional()
  @ValidateNested()
  @Type(() => StoreOrderSnapshotDto)
  snapshot?: StoreOrderSnapshotDto;
}

export class CreateManualOrderDto {
  @IsOptional()
  @IsUUID()
  requestId?: string;

  @IsUUID()
  storeId!: string;

  @IsUUID()
  contactId!: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  uberDelivery?: boolean;

  @IsString()
  @MinLength(1)
  @MaxLength(10000)
  orderText!: string;
}

export class UpdateOrderStatusDto {
  @IsEnum(StoreOrderStatus)
  status!: StoreOrderStatus;
}

export class UpdateOrderContactDto {
  @IsUUID()
  contactId!: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  uberDelivery?: boolean;
}

export class UpdateDeliveryCardsDto {
  @IsArray()
  @ArrayMaxSize(6)
  @ArrayUnique()
  @IsIn(Object.values(StoreOrderStatus).filter((status) => status !== 'EXCLUIDO'), { each: true })
  statuses!: StoreOrderStatus[];
}

export const STORE_ORDERS_PAGE_SIZE = 200;

export class ListStoreOrdersDto {
  @IsOptional()
  @IsString()
  storeId?: string;

  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsEnum(StoreOrderStatus)
  status?: StoreOrderStatus;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(Math.floor(2_147_483_647 / STORE_ORDERS_PAGE_SIZE) + 1)
  page?: number;
}
