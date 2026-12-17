import { Node, type ClassDeclaration } from "ts-morph";
import type { ModelNode } from "../types.js";
import { packageRoot } from "./packages.js";

export type OrmFlavour = "typeorm" | "mongoose";

const OPERATIONS: Record<OrmFlavour, { read: RegExp; write: RegExp; inert: RegExp }> = {
  typeorm: {
    read: /^(find|findBy|findAndCount|findAndCountBy|findOne|findOneBy|findOneOrFail|findOneByOrFail|findByIds|findOneById|count|countBy|exist|exists|existsBy|existBy|sum|average|minimum|maximum|preload|createQueryBuilder)$/,
    write: /^(save|insert|update|updateAll|upsert|delete|deleteAll|remove|softDelete|softRemove|restore|recover|increment|decrement|clear)$/,
    // These build an object in memory and never reach the database.
    inert: /^(create|merge|hasId|getId|target|metadata)$/,
  },
  mongoose: {
    read: /^(find|findOne|findById|countDocuments|estimatedDocumentCount|count|exists|distinct|aggregate|where|watch)$/,
    write: /^(create|insertMany|insertOne|updateOne|updateMany|replaceOne|deleteOne|deleteMany|bulkWrite|bulkSave|findOneAndUpdate|findOneAndDelete|findOneAndReplace|findOneAndRemove|findByIdAndUpdate|findByIdAndDelete|findByIdAndRemove)$/,
    inert: /^(hydrate|schema|modelName|collection|name|populate)$/,
  },
};

export function ormOperation(flavour: OrmFlavour, operation: string): "read" | "write" | "inert" | null {
  const rules = OPERATIONS[flavour];
  if (rules.read.test(operation)) return "read";
  if (rules.write.test(operation)) return "write";
  return rules.inert.test(operation) ? "inert" : null;
}

const snakeCase = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

/** A TypeORM `@Entity()` or Nest Mongoose `@Schema()` class is a table or a collection. */
export function modelFromClass(file: string, declaration: ClassDeclaration, decoratorPackage: (name: string) => string | null): { model: Omit<ModelNode, "app">; flavour: OrmFlavour } | null {
  const name = declaration.getName();
  if (!name) return null;
  for (const decorator of declaration.getDecorators()) {
    const written = decoratorPackage(decorator.getName());
    const from = written && packageRoot(written);
    const flavour: OrmFlavour | null = decorator.getName() === "Entity" && from === "typeorm" ? "typeorm" : decorator.getName() === "Schema" && from === "@nestjs/mongoose" ? "mongoose" : null;
    if (!flavour) continue;
    const argument = decorator.getArguments()[0];
    let table = flavour === "typeorm" ? snakeCase(name) : name;
    const property = flavour === "typeorm" ? "name" : "collection";
    if (argument && Node.isStringLiteral(argument)) table = argument.getLiteralText();
    if (argument && Node.isObjectLiteralExpression(argument)) {
      const value = argument.getProperty(property);
      const initializer = value && Node.isPropertyAssignment(value) ? value.getInitializer() : undefined;
      if (initializer && Node.isStringLiteral(initializer)) table = initializer.getLiteralText();
    }
    const fieldCount = declaration.getInstanceProperties().filter((item) => Node.isPropertyDeclaration(item) && item.getDecorators().length > 0).length;
    return { flavour, model: { id: `model:${name}`, name, table, fieldCount, file, line: declaration.getNameNode()?.getStartLineNumber() ?? declaration.getStartLineNumber() } };
  }
  return null;
}
