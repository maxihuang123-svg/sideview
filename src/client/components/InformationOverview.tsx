import React from "react";
import { ArrowRight } from "lucide-react";
import type { DataModelEntity, DataModelState } from "../../shared/types";
import { products, shopArtwork } from "../../shared/demoCatalog";

const sample = products[0];
const illustration = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 126" color="#182522"><defs>' + shopArtwork +
  '</defs><ellipse cx="80" cy="113" rx="64" ry="9" fill="url(#shadow)"/><use href="#headset"/></svg>'
);

function ProductExample() {
  return (
    <figure className="sample">
      <div className="sample-picture"><img src={illustration} alt="" /></div>
      <dl>
        <div><dt>Name</dt><dd>{sample.title}</dd></div>
        <div><dt>Price</dt><dd>${sample.price}</dd></div>
        <div><dt>Stock</dt><dd>{sample.inStock ? "In stock" : "Sold out"}</dd></div>
        <div><dt>Category</dt><dd>{sample.category} headphones</dd></div>
      </dl>
      <figcaption>One product from the sample shop</figcaption>
    </figure>
  );
}

function fieldsOf(entity: DataModelEntity) {
  return entity.fields.filter((field) => !field.isKey && !field.isRelation && !/^(?:id|.* ID)$/i.test(field.friendlyName));
}

/** Read-only summary of the detected records. App data is never queried. */
export function InformationOverview({ model, demo, heading: Heading, onDetails }: {
  model: DataModelState;
  demo: boolean;
  heading: "h2" | "h3";
  onDetails: () => void;
}) {
  const important = [...model.entities].sort((a, b) => Number(b.recentlyChanged) - Number(a.recentlyChanged));
  const example = demo && model.entities.some((e) => e.name === "Product" && e.relations.some((r) => r.target === "Category"));
  return (
    <section className="information-overview" aria-label="What the app remembers">
      {example ? <ProductExample /> : important.slice(0, 4).map((entity) => {
        const fields = fieldsOf(entity);
        const related = entity.relations.map((r) => model.entities.find((e) => e.name === r.target)?.friendlyName ?? r.target);
        return (
          <article key={entity.id} className="record">
            <div className="record-head">
              <Heading>{entity.friendlyName}</Heading>
              {entity.recentlyChanged && <span className="changed-mark">Changed</span>}
            </div>
            {fields.length > 0 && <p>{fields.slice(0, 5).map((f) => f.friendlyName).join(", ")}
              {fields.length > 5 && " and " + (fields.length - 5) + " more"}</p>}
            {related.length > 0 && <p className="record-links">Linked to {related.slice(0, 3).join(", ")}</p>}
          </article>
        );
      })}
      <button type="button" className="btn" onClick={onDetails}>
        See all fields <ArrowRight size={15} aria-hidden />
      </button>
    </section>
  );
}
