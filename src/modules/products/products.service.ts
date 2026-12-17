import { type DataSource, type EntityManager, LessThan } from 'typeorm';
import { startsWith } from '../../platform/db/search.js';
import { inTransaction, lockById } from '../../platform/db/transaction.js';
import { notFound } from '../../platform/errors.js';
import type { FileChange } from '../../platform/http/upload.js';
import type { FilesService } from '../files/files.service.js';
import { Product } from './product.entity.js';

export type ProductValues = Pick<Product, 'name' | 'description' | 'price' | 'currency'>;

export class ProductsService {
  constructor(
    private readonly db: DataSource,
    private readonly files: FilesService,
  ) {}

  /** Newest first. Returns one more than `limit` when there are more. */
  list({ search, before, limit }: { search?: string; before?: string; limit: number }): Promise<Product[]> {
    return this.db.getRepository(Product).find({
      where: {
        ...(search === undefined ? {} : { name: startsWith(search) }),
        ...(before === undefined ? {} : { id: LessThan(before) }),
      },
      relations: { image: true },
      order: { id: 'DESC' },
      take: limit + 1,
    });
  }

  async get(id: string): Promise<Product> {
    const product = await this.db.getRepository(Product).findOne({ where: { id }, relations: { image: true } });
    if (!product) throw notFound('Product');
    return product;
  }

  create(values: ProductValues, image: FileChange): Promise<string> {
    return inTransaction(this.db, async (tx) => {
      const product = Object.assign(new Product(), values);
      await this.files.set(tx, product, 'imageId', image);
      await tx.save(product);
      return product.id;
    });
  }

  async update(id: string, changes: Partial<ProductValues>, image: FileChange): Promise<void> {
    await inTransaction(this.db, async (tx) => {
      const product = await lockProduct(tx, id);
      Object.assign(product, changes);
      await this.files.set(tx, product, 'imageId', image);
      await tx.save(product);
    });
  }

  async remove(id: string): Promise<void> {
    await inTransaction(this.db, async (tx) => {
      const product = await lockProduct(tx, id);
      await this.files.set(tx, product, 'imageId', null);
      await tx.remove(product);
    });
  }
}

/** Two edits at the same moment take turns. */
async function lockProduct(tx: EntityManager, id: string): Promise<Product> {
  const product = await lockById(tx, Product, id);
  if (!product) throw notFound('Product');
  return product;
}
