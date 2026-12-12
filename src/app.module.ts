import { join } from 'node:path';
import { Module } from '@nestjs/common';
import { TunakoModule } from '@tunako/nest';
import { IdCards } from './cards';
import { IdModule } from './id.module';

@Module({
  imports: [
    TunakoModule.forRoot({ app: 'id', migrationsDir: join(__dirname, '..', 'migrations'), cards: IdCards }),
    IdModule,
  ],
})
export class AppModule {}
