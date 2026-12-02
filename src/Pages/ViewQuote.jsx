import { useSupabase } from "../components/SupaBaseProvider";
import React, { Fragment, useState, useEffect, useRef } from "react";
import { ChevronDown, X, Upload } from "lucide-react";
import { Dialog, Transition } from "@headlessui/react";
import CustomSelect from "../components/CustomSelect";
import { Plus } from "lucide-react";
import EditableCell from "../components/Qoutes/EditableCell";
import { getImages } from "../components/SupaBaseProvider";
import EditableCellWithGenerics from "../components/Qoutes/EditableCellWithGenerics";
import { useNavigate } from "react-router-dom";
import { useLocation } from "react-router-dom";
import { useMessage } from "../components/Messages/MessageContext";
import MoreImageModel from "../components/Qoutes/MoreImageModel";
import { getStatusColor } from "../utils/designUtils";
import Loading from "../components/Loading";
export default function ViewQuote({ quoteId, forPdf, resolve }) {
  const navigate = useNavigate();
  const { supabase, session } = useSupabase();
  const isAuthenticated = session || false;
  const location = useLocation();
  const { showMessage } = useMessage();
  const quote =
    new URLSearchParams(location.search).get("quote") || quoteId || null;
  // Buyer links carry an unguessable share token (?share=...) instead of the quote number.
  const shareToken = new URLSearchParams(location.search).get("share");
  // A signed-in staff member still opens quotes by number; the token is for signed-out buyers.
  const buyerMode = !isAuthenticated && !!shareToken;
  const [formData, setFormData] = useState({
    agent: "",
    buyer: "",
    tags: "",
    status: "",
    gold: 2300,
    silver: 32,
  });

  // const [productInfo, setProductInfo] = useState();
  const [lineItems, setlineItems] = useState([]);
  const [isImageModelOpen, setImageModelOpen] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [editingCell, setEditingCell] = useState(null);
  // const [filter, setFilters] = useState();
  useEffect(() => {
    const updateStatusToViewed = async () => {
      if (buyerMode) {
        const { error } = await supabase.rpc("mark_quote_viewed_by_token", { p_token: shareToken });

        if (error) {
          console.error("Error updating quote status to viewed:", error);
        } else {
          console.log("Quote status updated to viewed");
        }
      }
    };

    updateStatusToViewed();
  }, [buyerMode, shareToken, supabase]);

  useEffect(() => {
    if (quote || buyerMode) {
      console.log(quote, "quote from params");
      const fetchQuote = async () => {
        setIsLoading(true);

        // Buyers (not signed in) get a buyer-safe copy from a server function; staff read the full view.
        const { data, error } = isAuthenticated
          ? await supabase.from("quote_with_lineitems_and_product").select("*").eq("quoteNumber", quote).single()
          : await supabase.rpc("get_shared_quote_by_token", { p_token: shareToken });

        if (error || !data) {
          console.error("Error fetching quote:", error);
          setIsLoading(false);
          if (resolve) resolve();
          return;
        }

        const { lineitems, ...quoteInfo } = data;
        // console.log(lineitems);
        setlineItems(lineitems);
        // // setProductInfo(processedLineItems);
        setFormData(quoteInfo);
        // console.log(data);

        if (error) {
          console.error("Error fetching samples:", error);
          setIsLoading(false);
          // Call resolve on error as well
          if (resolve) {
            resolve();
          }
          return;
        }
        // resetForm(data);
        // // setProductInfo(data)
        // // console.log(data);
        setIsLoading(false);
        // Remove resolve call from here - component isn't fully rendered yet
      };
      fetchQuote();
    } else {
      console.log("not displaying a quote");
      // Call resolve when no quote to display
      if (resolve) {
        resolve();
      }
    }
  }, [quote, shareToken, resolve, !!isAuthenticated]); // Added resolve to dependencies

  // New useEffect to call resolve when component is fully loaded and rendered
  useEffect(() => {
    if (!isLoading && lineItems.length > 0 && resolve) {
      console.log("ViewQuote component is fully loaded, calling resolve");
      // Small delay to ensure DOM is fully updated
      const timer = setTimeout(() => {
        resolve();
      }, 100);

      return () => clearTimeout(timer);
    }
  }, [isLoading, lineItems, resolve]);

  // Handle case when there are no line items but loading is done
  useEffect(() => {
    if (!isLoading && lineItems.length === 0 && resolve && quote) {
      console.log("ViewQuote loaded but no line items, calling resolve");
      const timer = setTimeout(() => {
        resolve();
      }, 100);

      return () => clearTimeout(timer);
    }
  }, [isLoading, lineItems, resolve, quote]);
  const handleSubmit = async (e) => {
    e.preventDefault();
    if (lineItems.length === 0) {
      showMessage("Please add items to the quote", "error");
      return;
    }
    if (quote) {
      updateIfChanged();
    }
    // onSave(formData);
    const { data, error } = await supabase.from("quotes").insert([formData]);
    // .select();

    if (error) {
      console.log(error);
    }
    setFormData({
      agent: "",
      buyer: "",
      tags: "",
      status: "",
      gold: 2300,
      silver: 32,
    });
    navigate("/quotes");
  };

  const fetchQuotesByCustomer = async (customerName) => {
    const { data, error } = await supabase
      .from("quotes")
      .select("*")
      .eq("customerName", customerName);

    if (error) {
      console.error("Error fetching quotes:", error);
      return [];
    }

    return data;
  };

  const handleChange = async (rowIndex, field, value) => {
    console.log(rowIndex, field, value, "rowIndex, field, value");
    if (field === "internalNote") {
      const lineItem = lineItems[rowIndex];
      // Only update if value is not empty and has changed
      if (value && value !== lineItem.internalNote) {
        const { error } = await supabase
          .from("lineItems")
          .update({ internalNote: value })
          .eq("id", lineItem.id);

        if (error) {
          console.error("Error updating internal note:", error);
        } else {
          console.log("Internal note updated for line item", lineItem.id);
        }
      }
    }
    setlineItems((prevItems) => {
      if (prevItems[rowIndex]) {
        prevItems[rowIndex] = { ...prevItems[rowIndex], [field]: value };
      }
      return prevItems;
    });
  };
  const handleChangeUnauthenticated = async (rowIndex, field, value ) => {
    console.log(
      rowIndex,
      field,
      value,
      "rowIndex, field, value in unauthenticated"
    );
    if(value===null){
      console.log("Empty value, not updating");
      return;
    }
    const { error } = await supabase.rpc("set_buyer_comment_by_token", {
      p_token: shareToken,
      p_line_item_id: rowIndex,
      p_comment: value,
    });

    if (error) {
      console.error("Error updating quote:", error);
    }
  };

  const updateIfChanged = async () => {
    const { data: currentData, error: fetchError } = await supabase
      .from("quotes")
      .select("*")
      .eq("quoteNumber", quote)
      .single();

    if (fetchError) {
      console.error("Error fetching current data:", fetchError);
      return;
    }

    // Find only the changed fields
    const changedFields = Object.keys(formData).reduce((acc, key) => {
      if (formData[key] !== currentData[key]) {
        // Updated reference to formData
        acc[key] = formData[key]; // Only keep changed fields
      }
      return acc;
    }, {});

    if (Object.keys(changedFields).length === 0) {
      console.log("No changes detected, skipping update.");
      return;
    }

    // Update only if something changed
    const { data, error } = await supabase
      .from("quotes")
      .update(changedFields)
      .eq("quoteNumber", quote)
      .select();

    if (error) {
      console.error("Error updating:", error);
    } else {
      console.log("Updated row:", data);
    }
  };

  const isAuthenticatedRender = () => {
    return (
      <div className="flex flex-col min-h-[80vh]">
        <div className="p-6   flex-1 flex flex-col">
          <div className="flex flex-wrap gap-2 items-start">
            <div className="flex flex-col">
              <h1 className="text-2xl font-bold text-gray-900">View Quote</h1>
              <select
                name="status"
                id=""
                value={formData.status}
                className={`p-2 ${getStatusColor}`}
                onChange={(e) =>
                  setFormData({ ...formData, status: e.target.value })
                }
              >
                <option value="Created:grey">Created:</option>
                <option value="Sent:yellow">Sent</option>
                <option value="Viewed:orange">Viewed</option>
                <option value="Paid:green">Paid</option>
              </select>
            </div>
          </div>
          <div className="flex flex-col justify-between  items-center mb-6 flex-1 h-full">
            <div className="flex flex-wrap gap-2 items-center">
              <span className="self-center">Metal Prices At:</span>
              <div className="flex flex-col items-evenly mb-1">
                <label htmlFor="gold_price" className="mb-2">
                  Gold Price
                </label>
                <input
                  type="number"
                  className=" block input shadow-sm focus:border-blue-500 focus:ring-blue-500 flex-1"
                  name="gold"
                  id="gold_price"
                  placeholder="2300"
                  value={formData.gold}
                  onChange={(e) =>
                    setFormData({ ...formData, gold: e.target.value })
                  }
                />
              </div>
              <div className="flex flex-col gap-2 mb-1">
                <label htmlFor="silver_price">Silver Price</label>
                <input
                  type="number"
                  className=" block input shadow-sm focus:border-blue-500 focus:ring-blue-500 flex-1"
                  name="silver"
                  id="silver_price"
                  placeholder="32"
                  value={formData.silver}
                  onChange={(e) =>
                    setFormData({ ...formData, silver: e.target.value })
                  }
                />
              </div>
            </div>
            <form
              onSubmit={handleSubmit}
              className="p-6 flex flex-col  flex-1 h-full"
            >
              <div className="flex flex-1 h-full ">
                <div className="overflow-auto h-full border border-gray-300 flex-1">
                  <table className="w-full min-w-max min-h-full border-collapse border border-gray-300 flex-1">
                    <thead className="bg-gray-200 sticky top-0 z-10">
                      <tr className="bg-gray-200">
                        <th className="border border-gray-300 p-2 w-20">
                          Item
                        </th>
                        <th className="border border-gray-300 p-2 w-20">
                          Image
                        </th>
                        <th className="border border-gray-300 p-2 w-20">
                          Description
                        </th>
                        <th className="border border-gray-300 p-2 w-20">
                          Weight
                        </th>
                        <th className="border border-gray-300 p-2 w-20">
                          Price
                        </th>
                        <th className="border border-gray-300 p-2 w-20">
                          Internal Note
                        </th>
                        {forPdf ? (
                          ""
                        ) : (
                          <th className="border border-gray-300 p-2 w-20">
                            Buyer Remark
                          </th>
                        )}
                      </tr>
                    </thead>
                    {isLoading ? (
                      <Loading />
                    ) : (
                      <tbody>
                        {lineItems.map((lineItem, index) => {
                          // console.log(
                          //   lineItem.productId,
                          //   "lineItem.productId in view Quote"
                          // );

                          let product = lineItem.product;

                          // productInfo.find(
                          //   (product) => product.id === lineItem.productId
                          // );
                          console.log(product, "product in view Quote");
                          // console.log(product,'product')
                          return (
                            <tr key={index}>
                              <td className="border border-gray-300 p-2 text-center">
                                <span className="flex flex-col">
                                  {product.styleNumber}
                                </span>
                              </td>
                              <td className="border border-gray-300 p-2 text-center">
                                <div className="flex flex-col">
                                  <img
                                    crossOrigin="anonymous"
                                    src={`${process.env.VITE_DB_HOST_URL}${product.images[0]}`}
                                    alt={product.styleNumber}
                                  />
                                  {product.images.length > 1 ? (
                                    <button
                                      onClick={(e) => {
                                        e.preventDefault();
                                        setImageModelOpen(true);
                                      }}
                                      className="px-2 py-2 bg-chabot-gold text-white rounded"
                                    >
                                      {" "}
                                      More Photos
                                    </button>
                                  ) : (
                                    ""
                                  )}
                                  <MoreImageModel
                                    onClose={() => setImageModelOpen(false)}
                                    images={product.images}
                                    isOpen={isImageModelOpen}
                                  />
                                </div>
                              </td>
                              <td className="border border-gray-300 p-2 text-center">
                                {product.description}
                              </td>
                              <td className="border border-gray-300 p-2 text-center">
                                {product.salesWeight}g
                              </td>
                              <td className="border border-gray-300 p-2 text-center">
                                ${lineItem.salesPrice}
                              </td>
                              <EditableCellWithGenerics
                                handleChange={handleChange}
                                setEditingCell={setEditingCell}
                                editingCell={editingCell}
                                id={index}
                                cellType={"internalNote"}
                                data={lineItem.internalNote} // Placeholder for actual data
                              />
                              {forPdf ? (
                                ""
                              ) : (
                                <td className="border border-gray-300 p-2 text-center">
                                  {formData.buyerComments || "No Remarks"}
                                </td>
                              )}
                            </tr>
                          );
                        })}
                      </tbody>
                    )}
                  </table>
                </div>
              </div>
              <div className="flex flex-wrap w-full justify-between self-end gap-2">
                <div className="flex flex-row mb-1 gap-2 flex-wrap">
                  <div className="flex flex-col mb-1">
                    <label htmlFor="">Reference</label>
                    <input
                      type="text"
                      className=" block input shadow-sm focus:border-blue-500 focus:ring-blue-500 flex-1"
                      name="reference"
                      id=""
                      placeholder="Customer Ref / Labels"
                      value={formData.tags}
                      onChange={(e) =>
                        setFormData({ ...formData, tags: e.target.value })
                      }
                    />
                  </div>
                  <div className="flex flex-col mb-1">
                    <label htmlFor="buyer">Prepared For</label>
                    <CustomSelect
                      onSelect={(option) => {
                        const { categories, value } = option;
                        setFormData({ ...formData, buyer: value });
                      }}
                      version={"customers"}
                      hidden={false}
                      informationFromDataBase={formData.buyer}
                    />
                  </div>
                </div>

                <div className="mt-6 flex justify-self-end space-x-3">
                  <button
                    type="button"
                    className="px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 border border-gray-300 rounded-md"
                    onClick={() => navigate("/quotes")}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="px-4 py-2 text-sm font-medium text-white bg-chabot-gold hover:bg-opacity-90 rounded-md"
                  >
                    {quote ? "Update Quote" : "Add Quote"}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      </div>
    );
  };
  const isNotAuthenticatedRender = () => {
    console.log("not authenticated", formData.retailPrice);
    return (
      <div className="flex flex-col min-h-[80vh]">
        <div className="p-6   flex-1 flex flex-col">
          <div className="flex flex-col justify-between  items-center mb-6 flex-1 h-full">
            {/* <div className="flex flex-row gap-2 " >
                                <span className='self-center'>Metal Prices At:</span>
                                <div className="flex flex-col mb-1">
                                    <label htmlFor="gold_price">Gold Price</label>
                                    <input type="number" className=" block input shadow-sm focus:border-blue-500 focus:ring-blue-500 flex-1" name="gold" id="gold_price" placeholder='2300' value={formData.gold} onChange={(e) => setFormData({...formData, gold: e.target.value})}/>
                                </div>
                                <div className="flex flex-col mb-1">
                                    <label htmlFor="silver_price">Silver Price</label>
                                    <input type="number" className=' block input shadow-sm focus:border-blue-500 focus:ring-blue-500 flex-1' name="silver" id="silver_price" placeholder='32' value={formData.silver} onChange={(e) => setFormData({...formData, silver: e.target.value})}/>
                                </div>
                            </div> */}
            <form className="p-6 flex flex-col  flex-1 h-full">
              <div className="flex  h-full flex-col">
                {/* <div className="w-64 bg-white h-screen border-r border-gray-200 fixed left-0 top-0"> */}
                <div className="p-6">
                  <div className="flex flex-col items-center">
                    <div className="text-[#C5A572] text-3xl font-serif tracking-wider">
                      E CHABOT
                    </div>
                    <div className="text-[#C5A572] text-sm mt-1">EST. 1993</div>
                  </div>
                </div>

                <div className="flex flex-wrap justify-between gap-2">
                  <h1 className=" py-5 text-xl font-bold">Quote</h1>
                  <div className="flex flex-wrap gap-2">
                    {/* <span className="self-center">Metal Prices At:</span> */}
                    <div className="flex flex-col gap-2 mb-1">
                      <label htmlFor="gold_price">Gold Price:</label>
                      <span className="border-2 border-black p-2 rounded">
                        ${formData.gold}
                      </span>
                    </div>
                    <div className="flex flex-col gap-2 mb-1">
                      <label htmlFor="silver_price">Silver Price:</label>
                      <span className="border-2 border-black p-2 rounded">
                        {" "}
                        ${formData.silver}
                      </span>
                    </div>
                  </div>
                </div>
                <div className="overflow-auto h-full border border-gray-300 flex-1">
                  <table className="w-full min-w-max min-h-full border-collapse border border-gray-300 flex-1">
                    <thead className="bg-gray-200 sticky top-0 z-10">
                      <tr className="bg-gray-200">
                        <th className="border border-gray-300 p-2 w-20">
                          Item
                        </th>
                        <th className="border border-gray-300 p-2 w-20">
                          Image
                        </th>
                        <th className="border border-gray-300 p-2 w-20">
                          Weight
                        </th>
                        <th className="border border-gray-300 p-2 w-20">
                          Price
                        </th>
                        {/* <th className="border border-gray-300 p-2 w-20">Internal Note</th> */}
                        {forPdf ? (
                          ""
                        ) : (
                          <th className="border border-gray-300 p-2 w-20">
                            Buyer Remarks
                          </th>
                        )}
                      </tr>
                    </thead>
                    {/* <tbody>
                      {lineItems.map((lineItem, index) => {
                        let product = productInfo.find(
                          (product) => product.id === lineItem.productId
                        );

                        console.log(product,'product')
                        return (
                          <tr key={index}>
                            <td className="border border-gray-300 p-2 text-center">
                              <span className="flex flex-col">
                                {product.styleNumber}
                              </span>
                            </td>
                            <td className="border border-gray-300 p-2 text-center">
                              <div className="flex flex-col">
                                <img
                                  crossOrigin="anonymous"
                                  src={product.images[0] ? `${product.images[0]}?pdf=1` : null}
                                  alt={product.styleNumber}
                                />
                                {product.images.length > 1 && !forPdf? (
                                  <button
                                    onClick={(e) => {
                                      e.preventDefault();
                                      setImageModelOpen(true);
                                    }}
                                    className="px-2 py-2 bg-chabot-gold text-white rounded"
                                  >
                                    {" "}
                                    More Photos
                                  </button>
                                ) : (
                                  ""
                                )}
                                <MoreImageModel
                                  onClose={() => setImageModelOpen(false)}
                                  images={product.images}
                                  isOpen={isImageModelOpen}
                                />
                              </div>
                            </td>
                            <td className="border border-gray-300 p-2 text-center">
                              {product.salesWeight}g
                            </td>
                            <td className="border border-gray-300 p-2 text-center">
                              ${lineItem.salesPrice}
                            </td>
                            {!forPdf? <EditableCellWithGenerics
                              handleChange={handleChangeUnauthenticated}
                              setEditingCell={setEditingCell}
                              editingCell={editingCell}
                              id={lineItem.id}
                              cellType={"BuyerComments"}
                              data={
                                lineItem.BuyerComment.trim() === ""
                                  ? null
                                  : lineItem.buyerComment
                              } // Placeholder for actual data
                            />:""}
                          </tr>
                        );
                      })}
                    </tbody> */}
                    <tbody>
                      {isLoading ? <Loading /> : ""}
                      {lineItems.map((lineItem, index) => {
                        let product = lineItem.product;

                        return (
                          <tr
                            key={index}
                            className={`border border-gray-300 ${
                              index < 3
                                ? ""
                                : index % 10 === 0
                                ? "break-before-page"
                                : "break-inside-avoid"
                            }`}
                          >
                            <td className="border border-gray-300 p-2 text-center">
                              <span className="flex flex-col">
                                {product.styleNumber}
                              </span>
                            </td>
                            <td className="border border-gray-300 p-2 text-center">
                              <div className="flex flex-col">
                                <img
                                  crossOrigin="anonymous"
                                  src={`${process.env.VITE_DB_HOST_URL}${product.images[0]}`}
                                  alt={product.styleNumber}
                                />
                              </div>
                            </td>
                            <td className="border border-gray-300 p-2 text-center">
                              {product.salesWeight}g
                            </td>
                            <td className="border border-gray-300 p-2 text-center">
                              ${lineItem.salesPrice}
                            </td>
                            {!forPdf ? (
                              <EditableCellWithGenerics
                                handleChange={handleChangeUnauthenticated}
                                setEditingCell={setEditingCell}
                                editingCell={editingCell}
                                id={lineItem.lineItemId}
                                cellType={"BuyerComments"}
                                data={
                                  // The view exposes "BuyerComment" as the JSON key "buyerComment"
                                  // (lowercase b). Reading lineItem.BuyerComment was always undefined,
                                  // which is why saved remarks never appeared on reload.
                                  !lineItem.buyerComment ||
                                  lineItem.buyerComment.trim() === ""
                                    ? null
                                    : lineItem.buyerComment
                                } // Placeholder for actual data
                              />
                            ) : (
                              ""
                            )}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                {/* Client requested to remove total section uncomment if requested again */}
                {/* <div className="w-full border-b border-x border-gray-300 p-2 pl-3">
                  <span>
                    Quote Total:
                    {lineItems
                      .reduce((total, item) => total + item.salesPrice, 0)
                      .toFixed(2)}
                  </span>
                </div> */}
              </div>
            </form>
          </div>
        </div>
      </div>
    );
  };

  // The PDF gets its own layout: logo, then the jewelry, with style / weight /
  // price under each piece. Fixed 720px width = the 7.5in printable width
  // once QuotePDFGenerator applies its 0.5in page margins, so html2pdf maps
  // it onto letter portrait predictably instead of inheriting the viewport.
  // Kept separate from the two on-screen renders so the buyer's web view and
  // its remarks column are untouched.
  const pdfRender = () => {
    const host = process.env.VITE_DB_HOST_URL;

    return (
      <div
        style={{
          width: 720,
          padding: 0,
          background: "#ffffff",
          fontFamily: 'Jost, "Helvetica Neue", Helvetica, Arial, sans-serif',
          color: "#1c1a17",
        }}
      >
        <div style={{ textAlign: "center", paddingBottom: 34 }}>
          <img
            crossOrigin="anonymous"
            src="/echabot-logo.png"
            alt="E. Chabot"
            style={{ width: 213, height: "auto", display: "inline-block" }}
          />
        </div>

        {isLoading ? <Loading /> : null}

        {/* font-size:0 kills the whitespace between inline-block cards */}
        <div style={{ fontSize: 0 }}>
          {lineItems.map((lineItem, index) => {
            const product = lineItem.product || {};
            const image = product.images && product.images[0];

            return (
              <div
                key={lineItem.lineItemId || index}
                style={{
                  display: "inline-block",
                  verticalAlign: "top",
                  width: 226,
                  marginLeft: index % 3 === 0 ? 0 : 21,
                  marginBottom: 26,
                  textAlign: "center",
                  fontSize: 12,
                  breakInside: "avoid",
                  pageBreakInside: "avoid",
                }}
              >
                <div
                  style={{
                    height: 200,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  {image ? (
                    <img
                      crossOrigin="anonymous"
                      src={`${host}${image}`}
                      alt={product.styleNumber}
                      style={{
                        maxHeight: 200,
                        maxWidth: "92%",
                        objectFit: "contain",
                      }}
                    />
                  ) : null}
                </div>

                <div
                  style={{
                    marginTop: 12,
                    fontSize: 11.5,
                    fontWeight: 400,
                    letterSpacing: "0.16em",
                  }}
                >
                  {product.styleNumber}
                </div>
                <div
                  style={{
                    marginTop: 5,
                    fontSize: 11,
                    color: "#8a857c",
                    letterSpacing: "0.06em",
                  }}
                >
                  {product.salesWeight != null ? `${product.salesWeight} g` : ""}
                  &nbsp;&nbsp;&nbsp;${Number(lineItem.salesPrice || 0).toFixed(2)}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  if (forPdf) return pdfRender();

  return (
    <div className="flex flex-col min-h-[80vh]">
      {isAuthenticated ? isAuthenticatedRender() : isNotAuthenticatedRender()}
    </div>
  );
}
