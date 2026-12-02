import React, { useState, useRef, useEffect, useLayoutEffect } from "react";
import SelectAllCheckbox from "../SelectAllCheckbox";
import { Link, FileSearch } from "lucide-react";
import EmptyState from "../EmptyState";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faFilePdf, faFileExcel } from "@fortawesome/free-solid-svg-icons";
import EditableCell from "./EditableCell";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useSupabase } from "../SupaBaseProvider";
import QuotePDFGenerator from "../Pdf/QuotePDFGenerator";
import { exportToCsv, exportToExcel } from "../../utils/exportOrderToExcel";
import Pagination from "../MiscComponenets/Pagination";
import usePersistedState from "../../Hooks/usePersistedState";
import { ArrowUp, ArrowDown, ArrowUpDown } from "lucide-react";

const SORT_KEYS = ["created_at", "id", "quoteTotal"];
const GridComponent = ({ quotes, setQuotes, selected,setSelected}) => {
  const navigate = useNavigate();
  const { supabase } = useSupabase();
  const [editingCell, setEditingCell] = useState(null);
  const [sort, setSort] = usePersistedState("quotes.sort", { key: "created_at", dir: "desc" }, (v) => v && SORT_KEYS.includes(v.key) && (v.dir === "asc" || v.dir === "desc"));
  // const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const [totalPages, setTotalPages] = useState(null);
  const [copiedRowId, setCopiedRowId] = useState(null); // State to track which row was copied
  const [rowType, setRowType] = useState(null); // State to track the type of row copied
  // const hasFetchedQuotes = useRef(false);
   const [searchParams, setSearchParams] = useSearchParams(); // React Router hook for query params
  const page = parseInt(searchParams.get("page") || "0", 10);
  const buyer = searchParams.getAll('customer') || ""; // Get the buyer filter from the URL


  // Fixed-size table box: the whole Quotes page fits the screen with no page scroll at all.
  // The box fills the space from where it starts down to the paginator (everything below it --
  // the paginator itself and the bottom padding of the page/layout around it -- is measured, not
  // guessed), so it takes the same space whatever the data, and the page size is however many
  // rows fit in it. Re-measured on resize / layout change.
  const boxRef = useRef(null);
  const [layout, setLayout] = useState(null); // { height, pageSize }
  const trimRef = useRef(0); // rows taken off the estimate when the real rows turn out taller
  const measureRef = useRef(null);
  const measuredWithRows = useRef(false);
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const desktop = () => window.innerWidth >= 768;
    const root = document.documentElement;
    const prevOverflow = root.style.overflowY;
    const measure = () => {
      if (!desktop()) {
        el.style.setProperty("--row-h", "auto");
        root.style.overflowY = prevOverflow;
        setLayout((l) => (l && l.height === null && l.pageSize === 10 ? l : { height: null, pageSize: 10 }));
        return;
      }
      root.style.overflowY = "hidden"; // the page itself never scrolls here
      const pagerH = el.nextElementSibling?.offsetHeight || 72;
      let below = pagerH;
      for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) {
        const cs = getComputedStyle(n);
        below += (parseFloat(cs.paddingBottom) || 0) + (parseFloat(cs.marginBottom) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
      }
      const top = el.getBoundingClientRect().top + window.scrollY;
      const height = Math.max(240, Math.floor(window.innerHeight - top - below - 2));
      const headH = (el.querySelector("thead")?.offsetHeight || 42) + 4; // + borders
      // Natural (unstretched) row height: clear the stretch first, then take the tallest real row
      // (fallback before any rows exist), with a little slack.
      el.style.setProperty("--row-h", "auto");
      const rows = Array.from(el.querySelectorAll("tbody tr[data-quote-row]"));
      const rowH = (rows.length ? Math.max(...rows.map((r) => r.offsetHeight)) : 63) + 1;
      const fit = Math.floor((height - headH) / rowH) - trimRef.current;
      const pageSize = Math.min(50, Math.max(3, fit));
      // Spread the leftover space evenly: rows are stretched so pageSize rows fill the box exactly.
      const rowPx = Math.floor((height - headH) / pageSize);
      el.style.setProperty("--row-h", `${Math.max(rowPx, rowH - 1)}px`);
      setLayout((l) => (l && l.height === height && l.pageSize === pageSize ? l : { height, pageSize }));
    };
    measureRef.current = measure;
    const onResize = () => {
      trimRef.current = 0;
      measure();
    };
    measure();
    window.addEventListener("resize", onResize);
    const ro = typeof ResizeObserver !== "undefined" && el.parentElement?.parentElement
      ? new ResizeObserver(measure)
      : null;
    ro?.observe(el.parentElement.parentElement);
    return () => {
      window.removeEventListener("resize", onResize);
      ro?.disconnect();
      root.style.overflowY = prevOverflow;
    };
  }, []);

  // Final guard: if the rows on screen still don't fit (cut off at the bottom), take one row off
  // the page size and re-measure, until everything fits.
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el || !layout?.height || loading) return;
    if (quotes.length > layout.pageSize) return; // still showing the previous (bigger) page
    if (!measuredWithRows.current && quotes.length) {
      // first real rows are on screen: re-measure with their true height
      measuredWithRows.current = true;
      measureRef.current?.();
      return;
    }
    if (el.scrollHeight - el.clientHeight > 1 && trimRef.current < 10 && layout.pageSize > 3) {
      trimRef.current += 1;
      measureRef.current?.();
    }
  }, [quotes, layout, loading]);

  useEffect(() => {
    if (!layout) return; // wait for the first measurement so we only fetch once
    fetchQuotes(page);
  }, [page, searchParams, sort, layout?.pageSize]);

  // Handle cell value change
  const handleChange = (rowId, field, value) => {
    const { data, error } = supabase
      .from("quotes")
      .update({ [field]: value })
      .eq("id", rowId);

    if (error) {
      console.error("Error updating quote:", error);
    }
    // console.log(rowId,field,value,'rowId,field,value')
    const updatedData = [...quotes];
    const index = updatedData.findIndex((item) => item.id === rowId);
    // console.log(updatedData,'updated data')

    updatedData[index][field] = value;
    setQuotes(updatedData);
  };
  const handleExportToExcel = async (quoteNumber, quoteId) => {
    const { data, error } = await supabase
      .from("quote_with_lineitems_and_product")
      .select(
        '*'
      )
      .eq("quoteNumber", quoteNumber)
      .single();

    if (error) {
      console.error("Error fetching quote for Excel export:", error);
      return;
    }
    const lineItems = data.lineitems || [];
    // const processedLineItems = data.map((item) => {
    //   console.log(item);
    //   const { starting_info, ...productData } = item.product; // Extract startingInfo and product data
    //   const { id, ...startingInfoData } = starting_info; // Extract id and other properties from startingInfo
    //   return {
    //     ...productData, // Spread the product data into the top-level object
    //     ...startingInfoData, // Spread the startingInfo data into the top-level object
    //   };
    // });
    console.log(lineItems, "sample data");
    exportToExcel(lineItems, `Quote_${quoteId}`);
  };

  const handleEditQuote = (quoteNumber) => {
    navigate(`/newQuote?quote=${quoteNumber}`);
  };
 
  const PAGE_SIZE = layout?.pageSize ?? 10;

  const handleCopyToClipboard = (shareToken, rowId) => {
    if (!shareToken) return;
    navigator.clipboard.writeText(
      `${window.location.origin}/viewQuote?share=${shareToken}`
    );
    setRowType("link");
    setCopiedRowId(rowId); // Set the copied row ID
    setTimeout(() => setCopiedRowId(null), 2000); // Reset after 2 seconds
  };

  const fetchQuotes = async () => {
    setLoading(true);
    const from = page * PAGE_SIZE;
    const to = from + PAGE_SIZE - 1;

    
    let query = supabase
      .from("quotes")
      .select(`
        *,
        buyer (
          id,
          name
        )
      `, { count: "exact" })
      .order(sort.key, { ascending: sort.dir === "asc" })
      .order("id", { ascending: false }) // stable tie-break
      .range(from, to);

    if (buyer.length > 0 && buyer) {
      query = query.in("buyer", buyer);
    }
    const { data, error, count } = await query;

    if (error) {
      console.error("Error fetching quotes:", error);
      setLoading(false);
      return;
    }

    setHasMore(data.length === PAGE_SIZE);
    if (count != null) setTotalPages(Math.max(1, Math.ceil(count / PAGE_SIZE)));

    setQuotes([ ...data]);
    // setPage(pageNumber + 1);
    setLoading(false);
  };

  
  const handleRowSelection = (rowId) => {
    setSelected((prevSelectedRows) => {
      const newSelectedRows = new Set(prevSelectedRows);
      if (newSelectedRows.has(rowId)) {
        newSelectedRows.delete(rowId); // Deselect the row
      } else {
        newSelectedRows.add(rowId); // Select the row
      }
      return newSelectedRows;
    });
  };

  const toggleSort = (key) => {
    setSort((s) => (s.key === key ? { key, dir: s.dir === "asc" ? "desc" : "asc" } : { key, dir: key === "created_at" || key === "quoteTotal" ? "desc" : "asc" }));
    if (page !== 0) {
      const next = new URLSearchParams(searchParams);
      next.delete("page");
      setSearchParams(next);
    }
  };
  const SortTh = ({ k, label }) => {
    const active = sort.key === k;
    const Icon = !active ? ArrowUpDown : sort.dir === "asc" ? ArrowUp : ArrowDown;
    return (
      <th
        className="border border-gray-300 p-0 w-20"
        aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}
      >
        <button
          type="button"
          onClick={() => toggleSort(k)}
          className="w-full inline-flex items-center justify-center gap-1 p-2 font-bold hover:bg-gray-300/60"
          title={`Sort by ${label.toLowerCase()}`}
        >
          {label}
          <Icon className={`w-3.5 h-3.5 ${active ? "text-gray-900" : "text-gray-400"}`} />
        </button>
      </th>
    );
  };

  return (
      <Pagination loading={loading} hasMore={hasMore} totalPages={totalPages}>

    <div
      ref={boxRef}
      style={layout?.height ? { height: layout.height } : undefined}
      className="overflow-x-auto overflow-y-hidden max-md:overflow-y-visible border border-gray-300"
      // onScroll={(e) => {
      //   const { scrollTop, scrollHeight, clientHeight } = e.currentTarget;
      //   const nearBottom = scrollHeight - scrollTop <= clientHeight + 50;

      //   if (nearBottom && !loading && hasMore) {
      //     fetchQuotes(page);
      //   }
      // }}
    >

      <table className="w-full min-w-max border-collapse border border-gray-300 table-sticky">
        <thead className="bg-gray-200">
          <tr className="bg-gray-200">
            <th className="border border-gray-300 p-2 w-20">
              <SelectAllCheckbox
                className="w-5 h-5 max-md:w-6 max-md:h-6"
                total={quotes.length}
                selected={quotes.filter((q) => selected.has(q.id)).length}
                onToggle={(checked) =>
                  setSelected(checked ? new Set(quotes.map((q) => q.id)) : new Set())
                }
              />
            </th>
            <SortTh k="created_at" label="Quote Date" />
            <SortTh k="id" label="Quote Number" />
            <SortTh k="quoteTotal" label="Quote Total" />
            {/* <th className="border border-gray-300 p-2 w-20">Prepared By</th> */}
            <th className="border border-gray-300 p-2 w-20">For</th>
            <th className="border border-gray-300 p-2 w-20">
              Customer Ref / Labels
            </th>
            <th className="border border-gray-300 p-2 w-20">Status</th>
            <th className="border border-gray-300 p-2 w-20">Actions</th>
          </tr>
        </thead>
        <tbody>
          {!loading && quotes.length === 0 && (
            <tr>
              <td colSpan={20} className="border border-gray-300 bg-white">
                <EmptyState
                  icon={FileSearch}
                  title="No quotes to show"
                  hint={searchParams.toString() ? "A filter may be hiding them — clear the filters to see everything." : "Create your first quote with the New Quote button."}
                  action={searchParams.toString() ? { label: "Clear filters", onClick: () => setSearchParams({}) } : undefined}
                />
              </td>
            </tr>
          )}
          {quotes.map((row, index) => {
            return (
              <tr key={index} data-quote-row style={{ height: "var(--row-h, auto)" }}>
                <td className="text-center border border-gray-300">
                  <input type="checkbox" className="w-5 h-5 max-md:w-6 max-md:h-6" onChange={() => handleRowSelection(row.id)}
                    checked={selected.has(row.id)}/>
                </td>
                <td className="border border-gray-300 p-2 text-center">
                  <span className="flex flex-col">
                    {new Date(row.created_at).toLocaleDateString()}
                    <div className="flex flex-row  gap-2">
                      <button
                        onClick={() => handleEditQuote(row.quoteNumber)}
                        className="flex-1 bg-green-500 text-white px-2 py-1 rounded-md text-sm"
                      >
                        Edit/View{" "}
                      </button>
                      {/* <button onClick={()=> handleViewQuote(row.quoteNumber)} className="flex-1 bg-green-500 text-white px-2 py-1 rounded-md text-sm">View </button> */}
                    </div>
                  </span>
                </td>
                <td className="border border-gray-300 p-2 text-center">
                  {row.id}
                </td>
                <td className="border border-gray-300 p-2 text-center">
                  ${row.quoteTotal}
                </td>
                {/* <td className="border border-gray-300 p-2 text-center">
                  {row.agent}
                </td> */}
                <td className="border border-gray-300 p-2 text-center">
                  {row.buyer?.name}
                </td>
                <EditableCell
                  handleChange={handleChange}
                  setEditingCell={setEditingCell}
                  editingCell={editingCell}
                  row={row}
                  index={index}
                  cellType={"tags"}
                />
                <EditableCell
                  handleChange={handleChange}
                  setEditingCell={setEditingCell}
                  editingCell={editingCell}
                  row={row}
                  index={index}
                  cellType={"status"}
                />
                <td className="border border-gray-300 p-2 text-center">
                  <div className="flex w-full h-full justify-around">
                    <div className="relative group z-10">
                      {/* Label for Copy to Clipboard */}
                      {copiedRowId === row.id && rowType === "link" ? (
                        <label
                          htmlFor=""
                          className="absolute z-40 bottom-full mb-1 left-1/2 transform -translate-x-1/2 text-xs text-gray-600 bg-white px-2 py-1 rounded-md shadow-md"
                        >
                          Copied to clipboard
                        </label>
                      ) : (
                        <label
                          htmlFor=""
                          className="absolute z-40 bottom-full mb-1 left-1/2 transform -translate-x-1/2 text-xs text-gray-600 bg-white px-2 py-1 rounded-md hidden group-hover:block"
                        >
                          Copy to clipboard
                        </label>
                      )}
                      {/* Clickable Icon */}
                      <div
                        onClick={() =>
                          handleCopyToClipboard(row.share_token, row.id)
                        }
                        className="cursor-pointer z-0 max-md:p-2"
                        aria-label="Copy link to clipboard"
                      >
                        <Link className="text-black hover:text-blue-700" />
                      </div>
                    </div>
                    <div
                      onClick={() => {
                        setCopiedRowId(row.id); // Set the copied row ID
                        setRowType("pdf");
                        setTimeout(() => {
                          setCopiedRowId(null);
                          setRowType(null);
                        }, 2000);
                      }}
                      className="cursor-pointer max-md:p-2"
                    >
                      {/* <FontAwesomeIcon icon={faFilePdf} size="lg" /> */}
                      <div className="relative group z-10">
                        {copiedRowId === row.id && rowType === "pdf" ? (
                          <label
                            htmlFor=""
                            className="absolute z-40 bottom-full mb-1 left-1/2 transform -translate-x-1/2 text-xs text-gray-600 bg-white px-2 py-1 rounded-md shadow-md"
                          >
                            Downloading PDF...
                          </label>
                        ) : (
                          <label
                            htmlFor=""
                            className="absolute z-40 bottom-full mb-1 left-1/2 transform -translate-x-1/2 text-xs text-gray-600 bg-white px-2 py-1 rounded-md hidden group-hover:block"
                          >
                            Download PDF
                          </label>
                        )}
                        <QuotePDFGenerator
                          quoteId={row.id}
                          quoteNumber={row.quoteNumber}
                        />
                      </div>
                    </div>
                    <div
                      onClick={() => {
                        setCopiedRowId(row.id); // Set the copied row ID
                        setRowType("excel");
                        setTimeout(() => {
                          setCopiedRowId(null);
                          setRowType(null);
                        }, 2000);
                        handleExportToExcel(row.quoteNumber, row.id);
                      }}
                      className="cursor-pointer max-md:p-2"
                    >
                      <div className="relative group z-10">
                        {copiedRowId === row.id && rowType === "excel" ? (
                          <label
                            htmlFor=""
                            className="absolute z-40 bottom-full mb-1 left-1/2 transform -translate-x-1/2 text-xs text-gray-600 bg-white px-2 py-1 rounded-md shadow-md"
                          >
                            Downloading Excel...
                          </label>
                        ) : (
                          <label
                            htmlFor=""
                            className="absolute z-40 bottom-full mb-1 left-1/2 transform -translate-x-1/2 text-xs text-gray-600 bg-white px-2 py-1 rounded-md hidden group-hover:block"
                          >
                            Export to Excel
                          </label>
                        )}
                        <FontAwesomeIcon
                          icon={faFileExcel}
                          size="lg"
                          className="hover:text-blue-700"
                        />
                      </div>
                    </div>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

    </div>
      </Pagination>
  );
};

export default GridComponent;
