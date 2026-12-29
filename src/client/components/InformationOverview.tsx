import React from "react";
import { ArrowDown, ArrowRight, Check, Folder, Link2 } from "lucide-react";
import type { DataModelEntity, DataModelState } from "../../shared/types";
import { products, shopArtwork } from "../../shared/demoCatalog";

const sample = products[0];
const illustration = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 126" color="#182522"><defs>' + shopArtwork +
  '</defs><ellipse cx="80" cy="113" rx="64" ry="9" fill="url(#shadow)"/><use href="#headset"/></svg>'
);

function ProductExample() {
  return (
    <div className="sample-catalog">
      <div className="sample-caption">Example from the demo shop</div>
      <div className="sample-product">
        <div className="sample-picture"><img src={illustration} alt="" /></div>
        <div className="sample-info">
          <div className="sample-stock"><Check size={14} />{sample.inStock ? "In stock" : "Sold out"}</div>
          <strong>{sample.title}</strong>
          <span>${sample.price}</span>
        </div>
      </div>
      <div className="sample-relation"><ArrowDown size={20} /> Belongs to</div>
      <div className="sample-category">
        <Folder size={22} />
        <div><small>Category</small><strong>{sample.category} headphones</strong></div>
      </div>
    </div>
  );
}

function fieldsOf(entity: DataModelEntity) {
  return entity.fields.filter((field) => !field.isKey && !field.isRelation && !/^(?:id|.* ID)$/i.test(field.friendlyName));
}

/** Read-only summary of the detected records. App data is never queried. */
export function InformationOverview({ model, demo, onDetails }: {
  model: DataModelState;
  demo: boolean;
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
          <div key={entity.id} className="record-summary">
            <div className="record-title">
              <strong>{entity.friendlyName}</strong>{entity.recentlyChanged && <span>Changed</span>}
            </div>
            {fields.length > 0 && <p>{fields.slice(0, 5).map((f) => f.friendlyName).join(" · ")}
              {fields.length > 5 && " and " + (fields.length - 5) + " more"}</p>}
            {related.length > 0 && <small><Link2 size={14} /> Linked to {related.slice(0, 3).join(", ")}</small>}
          </div>
        );
      })}
      <button type="button" className="overview-link" onClick={onDetails}>
        See all fields <ArrowRight size={14} />
      </button>
    </section>
  );
}
