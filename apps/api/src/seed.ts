import 'dotenv/config';
import { PrismaService } from './prisma/prisma.service';
import { seed } from './seed-data';

async function main() {
  const { ADMIN_PHONE: phone, ADMIN_PASSWORD: password, ADMIN_NAME: name = 'Admin' } = process.env;
  const prisma = new PrismaService();
  try { await seed(prisma, phone && password ? { phone, password, name } : undefined); }
  finally { await prisma.$disconnect(); }
}
void main();
