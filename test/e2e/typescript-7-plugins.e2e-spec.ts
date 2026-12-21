import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  convertToCjs,
  createTempDir,
  npmInstall,
  readFileContent,
  removeLocalCli,
  removeTempDir,
  runNest,
  scaffoldAppWithDeps,
  writeFileContent,
} from './helpers.js';

/**
 * The `@nestjs/swagger` and `@nestjs/graphql` plugins on TypeScript 7 alone
 * have to give the same OpenAPI document and GraphQL schema as on TypeScript
 * 6. The plugins are released on their own, so this runs with the latest ones.
 */
describe('Nest compiler plugins with TypeScript 7 (e2e)', () => {
  let tmpDir: string;
  let appPath: string;
  let supported = false;

  beforeAll(() => {
    tmpDir = createTempDir('nest-e2e-ts7-plugins-');
    appPath = scaffoldAppWithDeps(tmpDir, 'ts7-plugins-app');
    try {
      npmInstall(
        appPath,
        '--save-dev typescript@^7.1 @nestjs/swagger @nestjs/graphql graphql',
      );
    } catch (error) {
      console.warn(`TypeScript 7 plugins e2e skipped: ${error}`);
      return;
    }
    removeLocalCli(appPath);
    for (const [file, content] of Object.entries(FILES)) {
      writeFileContent(path.join(appPath, file), content);
    }
    supported = true;
  });

  afterAll(() => {
    removeTempDir(tmpDir);
  });

  function build(plugins: unknown[]) {
    const configPath = path.join(appPath, 'nest-cli.json');
    const config = JSON.parse(readFileContent(configPath));
    config.compilerOptions = { deleteOutDir: true, plugins };
    writeFileContent(configPath, JSON.stringify(config));
    runNest('build', appPath);
    const output = execFileSync('node', ['describe.mjs'], {
      cwd: appPath,
      encoding: 'utf-8',
    });
    return JSON.parse(output) as {
      openapi: { components: { schemas: any }; paths: any };
      schema: string;
    };
  }

  const introspectComments = { introspectComments: true };
  const plugins = [
    { name: '@nestjs/swagger', options: introspectComments },
    { name: '@nestjs/graphql', options: introspectComments },
  ];

  it.each(['ESM', 'CommonJS'])(
    'gives the same API description as TypeScript 6 (%s)',
    (format) => {
      if (!supported) {
        return;
      }
      if (format === 'CommonJS') {
        convertToCjs(appPath);
      }
      const result = build(plugins);
      const code = readFileContent(path.join(appPath, 'dist/cat.dto.js'));
      // Any other plugin makes the CLI compile with TypeScript 6.
      const expected = build([...plugins, 'no-op-plugin']);

      expect(result).toEqual(expected);
      expect(code).toContain('_OPENAPI_METADATA_FACTORY');
      expect(result.openapi.components.schemas.CatDto.properties).toMatchObject(
        {
          name: { type: 'string', description: 'What it is called' },
          size: { type: 'string', enum: ['small', 'large'] },
          owner: { $ref: '#/components/schemas/OwnerDto' },
        },
      );
      expect(result.openapi.paths['/cats'].get.summary).toBe('Finds cats');
      expect(result.schema).toContain(
        '"""What it is called"""\n  name: String!',
      );
      expect(result.schema).toContain('friends: [CatModel!]');
    },
  );
});

const FILES: Record<string, string> = {
  'node_modules/no-op-plugin/index.js':
    'exports.before = () => () => (file) => file;',

  'src/shared.ts': `
export enum Kind { Indoor = 'indoor', Outdoor = 'outdoor' }
export type Size = 'small' | 'large';
export type Maybe<T> = T | null;
`,

  'src/owner.dto.ts': `
export class OwnerDto {
  name: string;
  since: Date;
}
`,

  'src/cat.dto.ts': `
import { ApiHideProperty, ApiProperty } from '@nestjs/swagger';
import { OwnerDto } from './owner.dto.js';
import { Kind, Maybe, Size } from './shared.js';

/** A cat */
export class CatDto {
  /** What it is called
   * @example 'Tom "the cat" — żółć' */
  name: string;
  age = 3;
  weight?: number;
  /** @deprecated */
  alive: boolean;
  kind: Kind = Kind.Indoor;
  kinds?: Kind[];
  size: Size;
  score: -1 | 0 | 1;
  nickname: string | null;
  owner: OwnerDto;
  owners: OwnerDto[];
  lost: Maybe<string>;
  labels: Record<string, string>;
  position: { x: number; y?: number };
  born: Date;
  anything: unknown;
  @ApiHideProperty() secret: string;
  @ApiProperty({ description: 'explicit' }) own: string;
  static count = 0;
  private hidden: string;
}
`,

  'src/cat.controller.ts': `
import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import { CatDto } from './cat.dto.js';

@Controller('cats')
export class CatController {
  /**
   * Finds cats
   * @param q what to look for
   * @throws {404} None there.
   */
  @Get() find(@Query('q') q?: string): Promise<CatDto[]> { return null!; }
  /** Finds one */
  @Get(':id') @ApiOperation({ tags: ['one'] })
  findOne(@Param('id') id: 'a' | 'b'): CatDto { return null!; }
  @Post() create(@Body() cat: CatDto): string { return ''; }
}
`,

  'src/cat.model.ts': `
import { Field, HideField, ID, ObjectType, registerEnumType } from '@nestjs/graphql';
import { OwnerModel } from './owner.model.js';
import { Kind } from './shared.js';

registerEnumType(Kind, { name: 'Kind' });

/** A cat */
@ObjectType()
export class CatModel {
  @Field(() => ID) id: string;
  /** What it is called */
  name: string;
  /** @deprecated ask the owner */
  age?: number;
  kind: Kind;
  owner: OwnerModel;
  friends?: CatModel[];
  @HideField() secret: string;
}
`,

  'src/owner.model.ts': `
import { ObjectType } from '@nestjs/graphql';
import { CatModel } from './cat.model.js';

@ObjectType()
export class OwnerModel {
  name: string;
  cats: CatModel[];
}
`,

  'src/cat.resolver.ts': `
import { Query, Resolver } from '@nestjs/graphql';
import { CatModel } from './cat.model.js';

@Resolver(() => CatModel)
export class CatResolver {
  @Query(() => CatModel) cat(): CatModel { return null!; }
}
`,

  'describe.mjs': `
import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { GraphQLSchemaBuilderModule, GraphQLSchemaFactory } from '@nestjs/graphql';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { printSchema } from 'graphql';
import * as controller from './dist/cat.controller.js';
import * as resolver from './dist/cat.resolver.js';

class AppModule {}
Module({
  imports: [GraphQLSchemaBuilderModule],
  controllers: [controller.CatController],
})(AppModule);
const app = await NestFactory.create(AppModule, { logger: false });
await app.init();
const openapi = SwaggerModule.createDocument(app, new DocumentBuilder().build());
const schema = await app.get(GraphQLSchemaFactory).create([resolver.CatResolver]);
console.log(JSON.stringify({ openapi, schema: printSchema(schema) }));
process.exit();
`,
};
