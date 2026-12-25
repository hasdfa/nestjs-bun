import { Injectable, Module } from '@nestjs/common';
import { InjectRepository, TypeOrmModule } from '@nestjs/typeorm';
import { Column, DataSource, Entity, PrimaryGeneratedColumn, Repository } from 'typeorm';
import { ItemStore, Items, itemTests } from './items.js';
import { database } from './services.js';

const db = await database();

@Entity('items')
class Item {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: 'text', unique: true }) title!: string;
}

@Injectable()
class TypeOrmItems extends ItemStore {
  constructor(@InjectRepository(Item) private readonly items: Repository<Item>, private readonly source: DataSource) { super(); }

  create(title: string) { return this.items.save({ title }); }
  list() { return this.items.find({ order: { id: 'ASC' } }); }
  async rename(id: number, title: string) {
    await this.items.update(id, { title });
    return this.items.findOneByOrFail({ id });
  }
  remove(id: number) { return this.items.delete(id); }
  createAll(titles: string[]) {
    return this.source.transaction(async manager => {
      for (const title of titles) await manager.insert(Item, { title });
    });
  }
  sleep() { return this.source.query('SELECT pg_sleep(0.3)'); }
}

@Module({
  imports: [
    TypeOrmModule.forRoot({ type: 'postgres', url: db.url, entities: [Item], synchronize: true, retryAttempts: 0 }),
    TypeOrmModule.forFeature([Item]),
  ],
  controllers: [Items],
  providers: [{ provide: ItemStore, useClass: TypeOrmItems }],
})
class TypeOrmItemsModule {}

itemTests('@nestjs/typeorm', TypeOrmItemsModule, db);
